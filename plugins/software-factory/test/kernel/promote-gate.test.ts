import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { PIN_GATE_FILE, pinFinding } from "../../src/kernel/preflight/pin.js";
import { linkDir } from "../helpers/dir-link.js";
import { gateAt } from "../helpers/pin-gate.js";
import { treeFile } from "../../scripts/tree-file.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
/** The promote entry and logic the fake repo's promote.sh invokes. */
const PROMOTE_ENTRY = path.join(PACKAGE_ROOT, "scripts/promote.ts");
const PROMOTE_LOGIC = path.join(PACKAGE_ROOT, "src/cli/commands/promote.ts");
const OK_TEST =
  'import { expect, it } from "bun:test";\nit("ok", () => { expect(1).toBe(1); });\n';
const RED_TEST =
  'import { expect, it } from "bun:test";\nit("red", () => { expect(1).toBe(2); });\n';
const TREE_TEST = [
  'import { expect, it } from "bun:test";',
  'import fs from "node:fs";',
  'import path from "node:path";',
  'it("gates against the rev tree", () => {',
  "  const tree = process.env.FACTORY_TREE_ROOT!;",
  '  expect(fs.existsSync(path.join(tree, "bootstrap/promote.sh"))).toBe(true);',
  '  expect(fs.existsSync(path.join(tree, "package.json"))).toBe(true);',
  '  expect(fs.existsSync(path.join(tree, "skills/run/SKILL.md"))).toBe(true);',
  "});",
  "",
].join("\n");

/**
 * The real promote.sh this test promotes with, copied into a fake repo with
 * its entry and logic beside it. A package-only export with no tree named
 * carries no script to exercise.
 */
const PROMOTE = treeFile("bootstrap/promote.sh");

/** A repo whose package gates pass or fail with only bun builtins. */
function fakeRepo(): TmpRepo {
  const repo = createTmpRepo();
  repo.writeFile(".gitignore", "node_modules\n");
  repo.writeFile("package.json", "{}\n");
  repo.writeFile("skills/run/SKILL.md", "skill\n");
  repo.writeFile(
    "plugins/software-factory/package.json",
    `${JSON.stringify(
      {
        name: "fake-pin",
        private: true,
        type: "module",
        scripts: {
          typecheck: "true",
          "test:gate": "bun test",
          format: "true",
          lint: "true",
          "schema-validation": "true",
        },
      },
      null,
      2,
    )}\n`,
  );
  // The entry, logic and logger are the same files the real script invokes;
  // the fake package carries the logger's loglevel dependency below.
  repo.writeFile(
    "plugins/software-factory/scripts/promote.ts",
    fs.readFileSync(PROMOTE_ENTRY, "utf8"),
  );
  repo.writeFile(
    "plugins/software-factory/src/cli/commands/promote.ts",
    fs.readFileSync(PROMOTE_LOGIC, "utf8"),
  );
  repo.writeFile(
    "plugins/software-factory/src/core/env.ts",
    fs.readFileSync(path.join(PACKAGE_ROOT, "src/core/env.ts"), "utf8"),
  );
  repo.writeFile(
    "plugins/software-factory/src/core/seam-marker.ts",
    fs.readFileSync(path.join(PACKAGE_ROOT, "src/core/seam-marker.ts"), "utf8"),
  );
  for (const rel of ["src/core/logger.ts", "src/core/logger-types.ts"]) {
    repo.writeFile(
      `plugins/software-factory/${rel}`,
      fs.readFileSync(path.join(PACKAGE_ROOT, rel), "utf8"),
    );
  }
  repo.writeFile(
    "plugins/software-factory/src/kernel/pins-root.ts",
    fs.readFileSync(path.join(PACKAGE_ROOT, "src/kernel/pins-root.ts"), "utf8"),
  );
  repo.writeFile("plugins/software-factory/test/ok.test.ts", OK_TEST);
  repo.writeFile("plugins/software-factory/test/tree.test.ts", TREE_TEST);
  repo.writeFile("bootstrap/promote.sh", fs.readFileSync(PROMOTE!, "utf8"));
  repo.commit("fake pin package");
  // Untracked, so the archive carries no dependencies; the bootstrap entry
  // still resolves the operator package's logger.
  linkDir(
    path.join(PACKAGE_ROOT, "node_modules"),
    path.join(repo.dir, "plugins/software-factory/node_modules"),
  );
  return repo;
}

function promote(
  repo: TmpRepo,
  pins: string,
  rev?: string,
): { code: number | null; stdout: string; stderr: string } {
  // Bare `bash` on Windows is the WSL launcher, which strips backslashes
  // from the script path and exits 127; hostOs().shell("") resolves Git's
  // `sh` there (bash elsewhere): spawn its executable with its spec env,
  // the script rides as argv, not `-c`
  const shell = hostOs().shell("");
  const result = spawnSync(
    shell.executable,
    [path.join(repo.dir, "bootstrap", "promote.sh"), ...(rev ? [rev] : [])],
    {
      cwd: repo.dir,
      env: {
        ...process.env,
        ...shell.env,
        FACTORY_PIN_ROOT: pins,
        FACTORY_PINS_KEPT: "2",
      },
      encoding: "utf8",
    },
  );
  return {
    code: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

describe.skipIf(PROMOTE === undefined)("promote records its gate", () => {
  it("writes an all-pass gate on the clean export and links it as current", () => {
    const repo = fakeRepo();
    const pins = makeTmp("factory-promote-");
    try {
      const rev = repo.git(["rev-parse", "--short=12", "HEAD"]).stdout.trim();
      // Never the working tree: an uncommitted file must not reach the pin.
      repo.writeFile("plugins/software-factory/UNCOMMITTED.txt", "worktree\n");
      const run = promote(repo, pins);
      expect(run.code).toBe(0);
      const build = path.join(pins, rev);
      expect(run.stdout.trim().split("\n").at(-1)).toBe(build);
      expect(gateAt(build)).toMatchObject({
        rev,
        typecheck: "pass",
        tests: "pass",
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
  });
});

describe.skipIf(PROMOTE === undefined)("promote records a red build", () => {
  it("keeps it off current and leaves the last green pin linked", () => {
    const repo = fakeRepo();
    const pins = makeTmp("factory-promote-");
    try {
      const greenRev = repo
        .git(["rev-parse", "--short=12", "HEAD"])
        .stdout.trim();
      expect(promote(repo, pins).code).toBe(0);
      const green = path.join(pins, greenRev);

      repo.writeFile("plugins/software-factory/test/red.test.ts", RED_TEST);
      const redRev = repo.commit("red pin package").slice(0, 12);
      const red = promote(repo, pins);
      expect(red.code).toBe(1);
      expect(red.stderr).toContain("not linked as current");

      const build = path.join(pins, redRev);
      expect(gateAt(build)).toMatchObject({
        rev: redRev,
        typecheck: "pass",
        tests: "fail",
      });
      expect(pinFinding(build)?.message).toContain("gate red: tests fail");
      // A red build is recorded, never linked: the launch would read this pin.
      expect(fs.realpathSync(path.join(pins, "current"))).toBe(
        fs.realpathSync(green),
      );
    } finally {
      repo.cleanup();
      fs.rmSync(pins, { recursive: true, force: true });
    }
  });
});

describe.skipIf(PROMOTE === undefined)(
  "promote re-gates an existing pin",
  () => {
    it("recreates a missing record and replaces a stale one", () => {
      const repo = fakeRepo();
      const pins = makeTmp("factory-promote-");
      try {
        const rev = repo.git(["rev-parse", "--short=12", "HEAD"]).stdout.trim();
        expect(promote(repo, pins).code).toBe(0);
        const build = path.join(pins, rev);
        fs.rmSync(path.join(build, PIN_GATE_FILE));
        expect(pinFinding(build)?.message).toContain("gate.yaml is missing");

        expect(promote(repo, pins).code).toBe(0);
        expect(gateAt(build)).toMatchObject({ rev, tests: "pass" });
        const staleAt = new Date(Date.now() - 60_000).toISOString();
        fs.writeFileSync(
          path.join(build, PIN_GATE_FILE),
          JSON.stringify({
            rev,
            typecheck: "fail",
            tests: "fail",
            at: staleAt,
          }),
        );
        expect(pinFinding(build)?.message).toContain("gate red");
        expect(promote(repo, pins).code).toBe(0);
        const gate = gateAt(build);
        expect(gate).toMatchObject({ rev, typecheck: "pass", tests: "pass" });
        expect(Date.parse(gate.at)).toBeGreaterThan(Date.parse(staleAt));
        expect(fs.realpathSync(path.join(pins, "current"))).toBe(
          fs.realpathSync(build),
        );
      } finally {
        repo.cleanup();
        fs.rmSync(pins, { recursive: true, force: true });
      }
    });
  },
);

describe.skipIf(PROMOTE === undefined)("promote names a revision", () => {
  it("promotes the rev it is given, not HEAD", () => {
    const repo = fakeRepo();
    const pins = makeTmp("factory-promote-");
    try {
      const old = repo.git(["rev-parse", "--short=12", "HEAD"]).stdout.trim();
      repo.writeFile("plugins/software-factory/test/ok2.test.ts", OK_TEST);
      repo.commit("a newer commit");
      const run = promote(repo, pins, old);
      expect(run.code).toBe(0);
      const build = path.join(pins, old);
      expect(gateAt(build).rev).toBe(old);
      expect(fs.realpathSync(path.join(pins, "current"))).toBe(
        fs.realpathSync(build),
      );
    } finally {
      repo.cleanup();
      fs.rmSync(pins, { recursive: true, force: true });
    }
  });
});
