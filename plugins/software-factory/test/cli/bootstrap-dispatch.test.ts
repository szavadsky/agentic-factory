import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  dispatchAssignment,
  dispatchTimeout,
  isFreeModel,
  logsDir,
  slotDir,
  stampNow,
  summarizeLog,
} from "../../src/cli/commands/bootstrap-dispatch.js";
import {
  AGENTD_OK,
  AGENTD_RED,
  cleanupRun,
  DISPATCH_SH,
  FAKE_BIN,
  runIt,
  setup,
} from "../helpers/bootstrap-dispatch.js";
import { makeTmp } from "../helpers/tmp.js";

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

describe("dispatch logic", () => {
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

  it.skipIf(process.platform === "win32")(
    "recreates the worktree when its registration outlived the directory",
    async () => {
      const s = setup(AGENTD_OK);
      const lines: string[] = [];
      try {
        expect(await runIt(s, lines, { model: "custom/model" })).toBe(0);
        // A crashed or externally cleaned run leaves the registration behind
        // with its directory gone; the next dispatch recreates the tree on the
        // same branch.
        fs.rmSync(s.wt, { recursive: true, force: true });
        expect(
          s.repo.git(["worktree", "list", "--porcelain"]).stdout,
        ).toContain(s.wt);

        expect(await runIt(s, lines, { model: "custom/model" })).toBe(0);
        expect(fs.existsSync(path.join(s.wt, ".git"))).toBe(true);
        expect(
          s.repo
            .git(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: s.wt })
            .stdout.trim(),
        ).toBe(`factory-v3-${s.name.toLowerCase()}`);
      } finally {
        cleanupRun(s);
      }
    },
    60_000,
  );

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

describe("bootstrap-assignment template lookup", () => {
  it("prefers .factory/prompts/top/messages/bootstrap-assignment.md over the built-in template", async () => {
    const s = setup(AGENTD_OK);
    const argvLog = path.join(s.root, "argv-override.txt");
    try {
      s.repo.writeFile(
        ".factory/prompts/top/messages/bootstrap-assignment.md",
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
          "plugins/software-factory/prompts/top/messages/bootstrap-assignment.md",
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
        ".factory/prompts/top/messages/bootstrap-assignment.md",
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

describe("bootstrap-assignment missing fragments", () => {
  it("names the missing fragment instead of claiming the template is absent", async () => {
    const s = setup(AGENTD_OK);
    try {
      s.repo.writeFile(
        ".factory/prompts/top/messages/bootstrap-assignment.md",
        "{% include 'rules/nope' %}\n",
      );
      s.repo.commit("bad include prompt");
      s.repo.git(["branch", "-f", "factory-v3", "HEAD"]);
      await expect(runIt(s, [], { model: "custom/model" })).rejects.toThrow(
        /names missing fragment "include\/rules\/nope"/,
      );
    } finally {
      cleanupRun(s);
    }
  }, 60_000);
});

describe.skipIf(DISPATCH_SH === undefined)(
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

describe("dispatch shell defaults", () => {
  it.skipIf(process.platform === "win32")(
    "defaults the logs dir when FACTORY_BOOTSTRAP_RUNS is empty",
    () => {
      const fallback = logsDir({});
      expect(logsDir({ FACTORY_BOOTSTRAP_RUNS: "" })).toBe(fallback);
      expect(logsDir({ FACTORY_BOOTSTRAP_RUNS: "   " })).toBe(
        path.resolve("   "),
      );
      expect(logsDir({ FACTORY_BOOTSTRAP_RUNS: "/tmp/runs" })).toBe(
        "/tmp/runs",
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "defaults the slot dir when FACTORY_SLOT_DIR is empty",
    () => {
      const fallback = slotDir({});
      expect(slotDir({ FACTORY_SLOT_DIR: "" })).toBe(fallback);
      expect(slotDir({ FACTORY_SLOT_DIR: "   " })).toBe(path.resolve("   "));
      expect(slotDir({ FACTORY_SLOT_DIR: "/tmp/slots" })).toBe("/tmp/slots");
    },
  );

  it("defaults the dispatch timeout when FACTORY_DISPATCH_TIMEOUT is empty", () => {
    const fallback = dispatchTimeout({});
    expect(dispatchTimeout({ FACTORY_DISPATCH_TIMEOUT: "" })).toBe(fallback);
    expect(dispatchTimeout({ FACTORY_DISPATCH_TIMEOUT: "   " })).toBe("   ");
    expect(dispatchTimeout({ FACTORY_DISPATCH_TIMEOUT: "30s" })).toBe("30s");
  });
});

describe("dispatch settings treat empty as unset", () => {
  it("refuses an empty required executable or model", async () => {
    const root = makeTmp("factory-dispatch-");
    try {
      await expect(
        dispatchAssignment({
          root,
          name: "n",
          model: "fake/model",
          env: { FACTORY_DISPATCH_BIN: "" },
        }),
      ).rejects.toThrow("FACTORY_DISPATCH_BIN is not set");
      await expect(
        dispatchAssignment({
          root,
          name: "n",
          env: {
            FACTORY_DISPATCH_BIN: "fake-harness",
            FACTORY_DISPATCH_MODEL: "",
          },
        }),
      ).rejects.toThrow("FACTORY_DISPATCH_MODEL is not set");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
