import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  dispatchAssignment,
  isFreeModel,
  stampNow,
  summarizeLog,
} from "../../src/cli/commands/bootstrap-dispatch.js";
import { treeFile } from "../helpers/run-configs.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
const DISPATCH_SH = treeFile("bootstrap/dispatch.sh");
const DISPATCH_ENTRY = path.join(PACKAGE_ROOT, "scripts/bootstrap-dispatch.ts");
const DISPATCH_LOGIC = path.join(
  PACKAGE_ROOT,
  "src/cli/commands/bootstrap-dispatch.ts",
);

/**
 * The dispatch logic runs the harness under GNU `timeout` and `flock`, which
 * macOS does not ship; its tests that reach the spawn need both.
 */
const HAS_GNU_TOOLS =
  Bun.which("timeout") !== null && Bun.which("flock") !== null;

const AGENTD_OK = `#!/bin/sh
if [ -n "$FACTORY_ARGV_LOG" ]; then
  printf '%s\n' "$@" > "$FACTORY_ARGV_LOG"
fi
printf '%s\n' '{"type":"step_start","sessionID":"ses_fake"}'
printf '%s\n' '{"type":"tool_use"}'
printf '%s\n' '{"type":"step_finish"}'
printf '%s\n' '{"type":"text","part":{"text":"done here"}}'
printf '%s\n' '{"type":"step_finish"}'
exit 0
`;

const AGENTD_RED = `#!/bin/sh
printf '%s\n' '{"type":"step_start","sessionID":"ses_red"}'
printf '%s\n' '{"type":"error","error":"boom one"}'
printf '%s\n' '{"type":"error","error":"boom two"}'
exit 3
`;

/** A fake harness executable on PATH, so no real agent ever launches. */
const FAKE_BIN = "fake-harness";

function fakeBinDir(script: string): string {
  const dir = makeTmp("factory-fakebin-");
  fs.writeFileSync(path.join(dir, FAKE_BIN), script, "utf8");
  fs.chmodSync(path.join(dir, FAKE_BIN), 0o755);
  return dir;
}

function seedRepo(): TmpRepo {
  const repo = createTmpRepo();
  repo.writeFile(".gitignore", "node_modules\n");
  repo.writeFile(
    "plugins/software-factory/package.json",
    `${JSON.stringify({ name: "fake", private: true, type: "module" }, null, 2)}\n`,
  );
  repo.writeFile(
    "plugins/software-factory/scripts/bootstrap-dispatch.ts",
    fs.readFileSync(DISPATCH_ENTRY, "utf8"),
  );
  repo.writeFile(
    "plugins/software-factory/src/cli/commands/bootstrap-dispatch.ts",
    fs.readFileSync(DISPATCH_LOGIC, "utf8"),
  );
  // The dispatch logic shares promote.ts's runSync; a bare fake repo has to
  // carry that module too.
  repo.writeFile(
    "plugins/software-factory/src/cli/commands/promote.ts",
    fs.readFileSync(
      path.join(PACKAGE_ROOT, "src/cli/commands/promote.ts"),
      "utf8",
    ),
  );
  repo.writeFile(
    "plugins/software-factory/src/core/env.ts",
    fs.readFileSync(path.join(PACKAGE_ROOT, "src/core/env.ts"), "utf8"),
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
  repo.writeFile(
    "plugins/software-factory/prompts/bootstrap-assignment.md",
    fs.readFileSync(
      path.join(PACKAGE_ROOT, "prompts/bootstrap-assignment.md"),
      "utf8",
    ),
  );
  repo.writeFile(
    "bootstrap/dispatch.sh",
    fs.readFileSync(DISPATCH_SH as string, "utf8"),
  );
  repo.commit("seed");
  fs.symlinkSync(
    path.join(PACKAGE_ROOT, "node_modules"),
    path.join(repo.dir, "plugins/software-factory/node_modules"),
    "dir",
  );
  repo.createBranch("factory-v3");
  return repo;
}

function worktreeOf(repo: TmpRepo, name: string): string {
  return path.join(path.dirname(repo.dir), name.toLowerCase());
}

/** A unique assignment name so a stale worktree can never collide. */
let counter = 0;
function uniqueName(): string {
  counter += 1;
  return `unique${process.pid}${counter.toString(36)}`;
}

interface RunSetup {
  repo: TmpRepo;
  fakeBin: string;
  root: string;
  name: string;
  wt: string;
}

function setup(script: string): RunSetup {
  const repo = seedRepo();
  const fakeBin = fakeBinDir(script);
  const root = makeTmp("factory-dispatch-");
  const name = uniqueName();
  return { repo, fakeBin, root, name, wt: worktreeOf(repo, name) };
}

function cleanupRun(s: RunSetup): void {
  fs.rmSync(s.wt, { recursive: true, force: true });
  s.repo.cleanup();
  fs.rmSync(s.fakeBin, { recursive: true, force: true });
  fs.rmSync(s.root, { recursive: true, force: true });
}

/** Runs one assignment, capturing the printed summary lines. */
async function runIt(
  s: RunSetup,
  lines: string[],
  opts: { model?: string; extraEnv?: NodeJS.ProcessEnv } = {},
): Promise<number> {
  const log = console.log;
  console.log = (msg: string) => lines.push(msg);
  try {
    return await dispatchAssignment({
      root: s.repo.dir,
      name: s.name,
      ...(opts.model ? { model: opts.model } : {}),
      env: {
        ...process.env,
        PATH: `${s.fakeBin}:${process.env.PATH}`,
        FACTORY_BOOTSTRAP_RUNS: path.join(s.root, "logs"),
        FACTORY_SLOT_DIR: path.join(s.root, "slots"),
        FACTORY_DISPATCH_BIN: path.join(s.fakeBin, FAKE_BIN),
        FACTORY_DISPATCH_TIMEOUT: "30s",
        ...opts.extraEnv,
      },
    });
  } finally {
    console.log = log;
  }
}

describe("dispatch helpers", () => {
  it("takes a model as free when its id ends with -free, whatever the prefix", () => {
    expect(isFreeModel("fake/model-free#max")).toBe(true);
    expect(isFreeModel("fake/model-free")).toBe(true);
    expect(isFreeModel("other-provider/other-model-free#high")).toBe(true);
    expect(isFreeModel("fake/model#max")).toBe(false);
    expect(isFreeModel("fake/free-model")).toBe(false);
    expect(isFreeModel("fake/model-freely")).toBe(false);
  });

  it("stamps logs in the shell's %Y%m%dT%H%M%S shape", () => {
    expect(stampNow(new Date("2026-11-23T04:05:06"))).toBe("20261123T040506");
  });

  it("summarizes a JSONL log, tolerating a missing file", async () => {
    const dir = makeTmp("factory-log-");
    try {
      expect(await summarizeLog(path.join(dir, "none.jsonl"))).toEqual({
        session: "",
        steps: 0,
        toolCalls: 0,
        errors: [],
        finalText: "",
      });
      const log = path.join(dir, "x.jsonl");
      fs.writeFileSync(
        log,
        [
          '{"type":"step_start","sessionID":"s1"}',
          '{"type":"tool_use"}',
          '{"type":"text","part":{"text":"first"}}',
          '{"type":"step_finish"}',
          '{"type":"text","part":{"text":"last"}}',
          "not json at all",
          "",
        ].join("\n"),
      );
      expect(await summarizeLog(log)).toEqual({
        session: "s1",
        steps: 1,
        toolCalls: 1,
        errors: [],
        finalText: "last",
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!HAS_GNU_TOOLS)("dispatch logic", () => {
  it("creates the worktree, runs the executable and prints the summary", async () => {
    const s = setup(AGENTD_OK);
    const logs = path.join(s.root, "logs");
    const argvLog = path.join(s.root, "argv.txt");
    const lines: string[] = [];
    try {
      expect(
        await runIt(s, lines, {
          model: "custom/model",
          extraEnv: { FACTORY_ARGV_LOG: argvLog },
        }),
      ).toBe(0);
      const out = lines.join("\n");
      const argv = fs.readFileSync(argvLog, "utf8");
      expect(argv).toContain(`bootstrap/assignments/${s.name}.md`);
      expect(argv).toContain(s.wt);
      expect(out).toContain(
        `assignment=${s.name} model=custom/model exit=0 log=`,
      );
      expect(out).toContain("session=ses_fake");
      expect(out).toContain("steps=2 tool_calls=1");
      expect(out).toContain("final text:");
      expect(out).toContain("done here");
      expect(
        fs.existsSync(path.join(s.wt, "plugins/software-factory/package.json")),
      ).toBe(true);
      expect(
        fs
          .readdirSync(logs)
          .some(
            (file) => file.startsWith(`${s.name}-`) && file.endsWith(".jsonl"),
          ),
      ).toBe(true);
    } finally {
      cleanupRun(s);
    }
  }, 60_000);

  it("returns the child's exit code and prints the last errors", async () => {
    const s = setup(AGENTD_RED);
    const lines: string[] = [];
    try {
      expect(await runIt(s, lines, { model: "custom/model" })).toBe(3);
      const out = lines.join("\n");
      expect(out).toContain("exit=3");
      expect(out).toContain('"boom one"');
      expect(out).toContain('"boom two"');
    } finally {
      cleanupRun(s);
    }
  }, 60_000);

  it("runs the rendered assignment template when MESSAGE is empty", async () => {
    const s = setup(AGENTD_OK);
    const argvLog = path.join(s.root, "argv-message.txt");
    try {
      expect(
        await runIt(s, [], {
          model: "custom/model",
          extraEnv: { FACTORY_ARGV_LOG: argvLog, MESSAGE: "" },
        }),
      ).toBe(0);
      const argv = fs.readFileSync(argvLog, "utf8");
      expect(argv).toContain(`bootstrap/assignments/${s.name}.md`);
      expect(argv).toContain(s.wt);
    } finally {
      cleanupRun(s);
    }
  }, 60_000);

  it("adds no -s flag when SESSION is empty", async () => {
    const s = setup(AGENTD_OK);
    const argvLog = path.join(s.root, "argv-session.txt");
    try {
      expect(
        await runIt(s, [], {
          model: "custom/model",
          extraEnv: { FACTORY_ARGV_LOG: argvLog, SESSION: "" },
        }),
      ).toBe(0);
      const argv = fs.readFileSync(argvLog, "utf8").split("\n");
      expect(argv).not.toContain("-s");
    } finally {
      cleanupRun(s);
    }
  }, 60_000);
});

describe.skipIf(!HAS_GNU_TOOLS)("dispatch slot lock", () => {
  it("takes the slot lock for a free model from the environment", async () => {
    const s = setup(AGENTD_OK);
    const slots = path.join(s.root, "slots");
    const lines: string[] = [];
    try {
      expect(
        await runIt(s, lines, {
          extraEnv: { FACTORY_DISPATCH_MODEL: "fake/model-free#max" },
        }),
      ).toBe(0);
      expect(lines.join("\n")).toContain("model=fake/model-free#max");
      expect(fs.existsSync(path.join(slots, `${FAKE_BIN}-free.lock`))).toBe(
        true,
      );
    } finally {
      cleanupRun(s);
    }
  }, 60_000);

  it("runs a non-free model without a slot lock", async () => {
    const s = setup(AGENTD_OK);
    const slots = path.join(s.root, "slots");
    try {
      expect(await runIt(s, [], { model: "custom/model" })).toBe(0);
      expect(fs.existsSync(path.join(slots, `${FAKE_BIN}-free.lock`))).toBe(
        false,
      );
    } finally {
      cleanupRun(s);
    }
  }, 60_000);
});

describe("dispatch settings", () => {
  it("fails loudly when the executable or the model is missing", async () => {
    const root = makeTmp("factory-dispatch-");
    try {
      await expect(
        dispatchAssignment({ root, name: "n", model: "fake/model", env: {} }),
      ).rejects.toThrow("FACTORY_DISPATCH_BIN is not set");
      await expect(
        dispatchAssignment({
          root,
          name: "n",
          env: { FACTORY_DISPATCH_BIN: "fake-harness" },
        }),
      ).rejects.toThrow("FACTORY_DISPATCH_MODEL is not set");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!HAS_GNU_TOOLS)("bootstrap-assignment template lookup", () => {
  it("prefers .factory/prompts/bootstrap-assignment.md over the built-in template", async () => {
    const s = setup(AGENTD_OK);
    const argvLog = path.join(s.root, "argv-override.txt");
    try {
      s.repo.writeFile(
        ".factory/prompts/bootstrap-assignment.md",
        "Override assignment {{name}} at {{worktree}}\n",
      );
      s.repo.commit("override prompt");
      s.repo.git(["branch", "-f", "factory-v3", "HEAD"]);
      expect(
        await runIt(s, [], {
          model: "custom/model",
          extraEnv: { FACTORY_ARGV_LOG: argvLog },
        }),
      ).toBe(0);
      expect(fs.readFileSync(argvLog, "utf8")).toContain(
        `Override assignment ${s.name} at ${s.wt}`,
      );
    } finally {
      cleanupRun(s);
    }
  }, 60_000);
});

describe("bootstrap-assignment template errors", () => {
  it("throws DispatchError when neither override nor built-in template exists", () => {
    const s = setup(AGENTD_OK);
    try {
      fs.rmSync(
        path.join(
          s.repo.dir,
          "plugins/software-factory/prompts/bootstrap-assignment.md",
        ),
      );
      s.repo.commit("drop builtin prompt");
      s.repo.git(["branch", "-f", "factory-v3", "HEAD"]);
      const res = spawnSync(
        "bun",
        [
          path.join(
            "plugins/software-factory",
            "scripts/bootstrap-dispatch.ts",
          ),
          s.name,
        ],
        {
          cwd: s.repo.dir,
          timeout: 60_000,
          env: {
            ...process.env,
            PATH: `${s.fakeBin}:${process.env.PATH}`,
            FACTORY_BOOTSTRAP_RUNS: path.join(s.root, "logs"),
            FACTORY_SLOT_DIR: path.join(s.root, "slots"),
            FACTORY_DISPATCH_BIN: path.join(s.fakeBin, FAKE_BIN),
            FACTORY_DISPATCH_MODEL: "custom/model",
            FACTORY_DISPATCH_TIMEOUT: "30s",
          },
          encoding: "utf8",
        },
      );
      expect(res.status).toBe(1);
      expect(res.stderr).toContain(
        "bootstrap-assignment prompt template not found",
      );
    } finally {
      cleanupRun(s);
    }
  }, 60_000);
});

describe("bootstrap-assignment unresolved tags", () => {
  it("throws DispatchError when an override leaves unresolved template tags", async () => {
    const s = setup(AGENTD_OK);
    try {
      s.repo.writeFile(
        ".factory/prompts/bootstrap-assignment.md",
        "Override {{name}} with {{unknown_var}}\n",
      );
      s.repo.commit("bad override prompt");
      s.repo.git(["branch", "-f", "factory-v3", "HEAD"]);
      await expect(runIt(s, [], { model: "custom/model" })).rejects.toThrow(
        "contains unresolved tags",
      );
    } finally {
      cleanupRun(s);
    }
  }, 60_000);
});

describe.skipIf(DISPATCH_SH === undefined || !HAS_GNU_TOOLS)(
  "dispatch.sh, the one-line face",
  () => {
    it("runs the logic through the script and passes arguments", () => {
      const s = setup(AGENTD_OK);
      try {
        const res = spawnSync(
          "bash",
          [
            path.join(s.repo.dir, "bootstrap", "dispatch.sh"),
            s.name,
            "custom/model",
          ],
          {
            cwd: s.repo.dir,
            timeout: 120_000,
            env: {
              ...process.env,
              PATH: `${s.fakeBin}:${process.env.PATH}`,
              FACTORY_BOOTSTRAP_RUNS: path.join(s.root, "logs"),
              FACTORY_SLOT_DIR: path.join(s.root, "slots"),
              FACTORY_DISPATCH_BIN: path.join(s.fakeBin, FAKE_BIN),
              FACTORY_DISPATCH_TIMEOUT: "30s",
            },
            encoding: "utf8",
          },
        );
        expect(res.status).toBe(0);
        expect(res.stdout).toContain(
          `assignment=${s.name} model=custom/model exit=0`,
        );
        expect(res.stdout).toContain("session=ses_fake");
        expect(
          fs.existsSync(
            path.join(s.wt, "plugins/software-factory/package.json"),
          ),
        ).toBe(true);
      } finally {
        cleanupRun(s);
      }
    }, 120_000);
  },
);
