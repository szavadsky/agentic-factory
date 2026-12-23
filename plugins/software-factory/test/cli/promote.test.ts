import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { promotePin, writePinGate } from "../../src/cli/commands/promote.js";
import { pinFinding } from "../../src/kernel/preflight/pin.js";
import { gateAt } from "../helpers/pin-gate.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

const OK_TEST =
  'import { expect, it } from "bun:test";\nit("ok", () => { expect(1).toBe(1); });\n';

/**
 * A gate test that only passes when the promote exports the tree root, so a
 * gate can read a sibling plugin straight out of the source tree.
 */
const TREE_ROOT_TEST = `import { expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
it("reads a sibling plugin through FACTORY_TREE_ROOT", () => {
  const root = process.env.FACTORY_TREE_ROOT;
  expect(root).toBeTruthy();
  expect(
    fs.existsSync(path.join(root as string, "plugins/self-improve/plugin.json")),
  ).toBe(true);
});
`;

/**
 * A gate test that only passes when the promote tree export carries the
 * rev's root `.gitignore`, as `treeFile(".gitignore")` reads it.
 */
const ROOT_GITIGNORE_TEST = `import { expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
it("reads the root .gitignore through FACTORY_TREE_ROOT", () => {
  const root = process.env.FACTORY_TREE_ROOT;
  expect(root).toBeTruthy();
  const gitignore = fs.readFileSync(
    path.join(root as string, ".gitignore"),
    "utf8",
  );
  expect(gitignore).toContain(".review-tmp/");
});
`;

/** The fake package's gate scripts; every gate is green unless overridden. */
const GREEN_SCRIPTS: Record<string, string> = {
  typecheck: "true",
  "test:gate": "bun test",
  format: "true",
  lint: "true",
  "schema-validation": "true",
};

/** Writes the fake package's gate scripts, one override making a gate red. */
function writeScripts(repo: TmpRepo, scripts: Record<string, string>): void {
  repo.writeFile(
    "plugins/software-factory/package.json",
    `${JSON.stringify(
      {
        name: "fake-pin",
        private: true,
        type: "module",
        scripts: { ...GREEN_SCRIPTS, ...scripts },
      },
      null,
      2,
    )}\n`,
  );
}

/** A repo whose plugin gates pass with only bun builtins. */
function fakeRepo(scripts: Record<string, string> = {}): TmpRepo {
  const repo = createTmpRepo();
  writeScripts(repo, scripts);
  repo.writeFile("plugins/software-factory/test/ok.test.ts", OK_TEST);
  repo.writeFile("bootstrap/run/tree.yaml", "aliases: {}\n");
  repo.writeFile("bootstrap/promote.sh", 'exec true "$@"\n');
  repo.commit("fake pin package");
  return repo;
}

/** Run one promote with the operator env overridden, returning its code. */
async function runPromote(
  repo: TmpRepo,
  pins: string,
  kept?: string,
  lines?: string[],
): Promise<number> {
  const log = console.log;
  const captured: string[] = lines ?? [];
  console.log = (msg: string) => captured.push(msg);
  try {
    return promotePin({
      repo: repo.dir,
      env: {
        ...process.env,
        FACTORY_PIN_ROOT: pins,
        FACTORY_PINS_KEPT: kept ?? "2",
      },
    });
  } finally {
    console.log = log;
  }
}

describe("promote gates a clean export", () => {
  it("writes gate.yaml and links it as current", async () => {
    const repo = fakeRepo();
    const pins = makeTmp("factory-promote-");
    const lines: string[] = [];
    try {
      const rev = repo.git(["rev-parse", "--short=12", "HEAD"]).stdout.trim();
      // An uncommitted file must not reach the pin.
      repo.writeFile("plugins/software-factory/UNCOMMITTED.txt", "worktree\n");
      expect(await runPromote(repo, pins, undefined, lines)).toBe(0);
      const build = path.join(pins, rev);
      expect(lines.at(-1)).toBe(build);
      expect(gateAt(build)).toMatchObject({
        rev,
        typecheck: "pass",
        tests: "pass",
        format: "pass",
        lint: "pass",
        schemaValidation: "pass",
      });
      expect(pinFinding(build)).toBeUndefined();
      expect(fs.existsSync(path.join(build, "UNCOMMITTED.txt"))).toBe(false);
      expect(fs.realpathSync(path.join(pins, "current"))).toBe(
        fs.realpathSync(build),
      );
    } finally {
      repo.cleanup();
      fs.rmSync(pins, { recursive: true, force: true });
    }
  }, 60_000);

  it("exports the tree root so a gate can read a sibling plugin", async () => {
    const repo = fakeRepo();
    const pins = makeTmp("factory-promote-");
    try {
      repo.writeFile(
        "plugins/self-improve/plugin.json",
        `${JSON.stringify({ name: "self-improve" }, null, 2)}\n`,
      );
      repo.writeFile(
        "plugins/software-factory/test/tree-root.test.ts",
        TREE_ROOT_TEST,
      );
      repo.commit("self-improve plugin for the tree root gate");
      // Green only if FACTORY_TREE_ROOT points at the source tree during gates.
      expect(await runPromote(repo, pins)).toBe(0);
      const rev = repo.git(["rev-parse", "--short=12", "HEAD"]).stdout.trim();
      expect(gateAt(path.join(pins, rev)).tests).toBe("pass");
    } finally {
      repo.cleanup();
      fs.rmSync(pins, { recursive: true, force: true });
    }
  }, 60_000);

  it("exports the root .gitignore so a gate can read this repo's ignore rules", async () => {
    const repo = fakeRepo();
    const pins = makeTmp("factory-promote-");
    try {
      repo.writeFile(".gitignore", ".review-tmp/\n");
      repo.writeFile(
        "plugins/software-factory/test/root-gitignore.test.ts",
        ROOT_GITIGNORE_TEST,
      );
      repo.commit("root .gitignore for the tree root gate");
      // Green only if the export carries the rev's root .gitignore.
      expect(await runPromote(repo, pins)).toBe(0);
      const rev = repo.git(["rev-parse", "--short=12", "HEAD"]).stdout.trim();
      expect(gateAt(path.join(pins, rev)).tests).toBe("pass");
    } finally {
      repo.cleanup();
      fs.rmSync(pins, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("promote prunes old builds", () => {
  it("keeps only the newest build beyond the kept count", async () => {
    const repo = fakeRepo();
    const pins = makeTmp("factory-promote-");
    try {
      for (let i = 0; i < 3; i++) {
        repo.writeFile(`marker-${i}.txt`, `${i}\n`);
        repo.commit(`commit ${i}`);
        expect(await runPromote(repo, pins, "1")).toBe(0);
      }
      const builds = fs
        .readdirSync(pins)
        .filter((name) => name !== "current" && !name.startsWith("."));
      // The oldest two are pruned; only the last build and the link remain.
      expect(builds.length).toBe(1);
      const current = fs.realpathSync(path.join(pins, "current"));
      expect(current).toBe(path.join(pins, builds[0] ?? ""));
      expect(pinFinding(current)).toBeUndefined();
    } finally {
      repo.cleanup();
      fs.rmSync(pins, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("promote treats an empty environment as unset", () => {
  it("keeps five builds when FACTORY_PINS_KEPT is empty", async () => {
    const repo = fakeRepo();
    const pins = makeTmp("factory-promote-");
    try {
      for (let i = 0; i < 6; i++) {
        repo.writeFile(`marker-${i}.txt`, `${i}\n`);
        repo.commit(`commit ${i}`);
        // An empty kept value must fall back to the default of 5, not 0.
        expect(await runPromote(repo, pins, "")).toBe(0);
      }
      const builds = fs
        .readdirSync(pins)
        .filter((name) => name !== "current" && !name.startsWith("."));
      expect(builds.length).toBe(5);
      expect(
        pinFinding(fs.realpathSync(path.join(pins, "current"))),
      ).toBeUndefined();
    } finally {
      repo.cleanup();
      fs.rmSync(pins, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("promote runs every declared gate", () => {
  it("keeps a format-red tree off current and records the red gate", async () => {
    const repo = fakeRepo();
    const pins = makeTmp("factory-promote-");
    try {
      const greenRev = repo
        .git(["rev-parse", "--short=12", "HEAD"])
        .stdout.trim();
      expect(await runPromote(repo, pins)).toBe(0);
      const green = path.join(pins, greenRev);

      writeScripts(repo, { format: "false" });
      const redRev = repo.commit("format-red pin package").slice(0, 12);

      expect(await runPromote(repo, pins)).toBe(1);
      const build = path.join(pins, redRev);
      expect(gateAt(build)).toMatchObject({
        rev: redRev,
        typecheck: "pass",
        tests: "pass",
        format: "fail",
        lint: "pass",
        schemaValidation: "pass",
      });
      expect(pinFinding(build)?.message).toContain("gate red: format fail");
      // A red build is recorded, never linked: the launch would read this pin.
      expect(fs.realpathSync(path.join(pins, "current"))).toBe(
        fs.realpathSync(green),
      );
    } finally {
      repo.cleanup();
      fs.rmSync(pins, { recursive: true, force: true });
    }
  }, 60_000);

  it("keeps a lint-red or schema-red tree off current too", async () => {
    const reds = [
      { script: "lint", key: "lint" },
      { script: "schema-validation", key: "schemaValidation" },
    ] as const;
    for (const { script, key } of reds) {
      const repo = fakeRepo({ [script]: "false" });
      const pins = makeTmp("factory-promote-");
      try {
        const rev = repo.git(["rev-parse", "--short=12", "HEAD"]).stdout.trim();
        expect(await runPromote(repo, pins)).toBe(1);
        const build = path.join(pins, rev);
        expect(gateAt(build)[key]).toBe("fail");
        expect(pinFinding(build)?.message).toContain("gate red");
        expect(fs.existsSync(path.join(pins, "current"))).toBe(false);
      } finally {
        repo.cleanup();
        fs.rmSync(pins, { recursive: true, force: true });
      }
    }
  }, 60_000);
});

describe("writePinGate", () => {
  it("writes the gate and rejects a bad verdict", () => {
    const dir = makeTmp("factory-gate-");
    const green = {
      typecheck: "pass",
      tests: "pass",
      format: "pass",
      lint: "pass",
      schemaValidation: "pass",
    } as const;
    try {
      writePinGate(dir, "0123456789ab", {
        ...green,
        tests: "fail",
        lint: "fail",
      });
      expect(gateAt(dir)).toMatchObject({
        rev: "0123456789ab",
        typecheck: "pass",
        tests: "fail",
        format: "pass",
        lint: "fail",
        schemaValidation: "pass",
      });
      expect(() =>
        writePinGate(dir, "x", { ...green, typecheck: "yes" as never }),
      ).toThrow("typecheck must be pass or fail");
      expect(() =>
        writePinGate(dir, "x", { ...green, schemaValidation: "no" as never }),
      ).toThrow("schemaValidation must be pass or fail");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
