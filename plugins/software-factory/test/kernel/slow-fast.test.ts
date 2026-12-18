import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { checkBase } from "../../src/kernel/baseline.js";
import { promptVars } from "../../src/kernel/flow-context-vars.js";
import { runGates } from "../../src/kernel/gates.js";
import { mergeTask } from "../../src/kernel/integrate/merge-task.js";
import { runGoal } from "../../src/kernel/launch.js";
import { builtinPrompts } from "../../src/kernel/prompts.js";
import {
  fastGates,
  fastTierOnly,
  recordSlowFastMode,
  slowGatesText,
} from "../../src/kernel/slow-fast.js";
import { resolveSlowFastMode } from "../../src/kernel/slow-fast-mode.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type {
  GateConfig,
  KernelRuntime,
  RunConfig,
  SlowFastMode,
} from "../../src/kernel/types.js";
import { testPriceSource } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import {
  runValidate,
  validRunConfig,
  withTmp,
  writeFile,
} from "../helpers/validate.js";
import { cleanup, DEFAULT_RUN_YAML, makeGoal } from "./e2e-helpers.js";
import { scriptKernelRoleFallbacks } from "./fake-defaults.js";
import { runtimeWith } from "./helpers.js";
import {
  commitOnBranch,
  makeRepoSetRuntime,
  makeWorkspace,
  prepareApprovedTask,
  runChecksFor,
  taskStateOf,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { outcome as goalOutcome } from "./test-env.js";

function runWith(mode: unknown): RunConfig {
  return { slowFastGate: { mode } } as unknown as RunConfig;
}

describe("gate tiers", () => {
  it("runs no slow-tier gate on a fast-tier selection", async () => {
    const root = makeTmp("factory-tiers-");
    try {
      const gates: GateConfig[] = [
        { id: "plain", command: "touch plain.ran" },
        { id: "quick", command: "touch quick.ran", tier: "fast" },
        {
          id: "slow",
          command: "touch slow.ran",
          tier: "slow",
          describe: "e2e",
        },
      ];
      const runtime = runtimeWith(root, gates);
      const checks = await runGates(runtime, root, fastTierOnly(runtime));
      expect(checks.map((c) => c.name).sort()).toEqual(["plain", "quick"]);
      expect(fs.existsSync(path.join(root, "slow.ran"))).toBe(false);
      expect(fs.existsSync(path.join(root, "plain.ran"))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs no slow-tier gate on a task check or a merge check", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "fast", command: "true" },
      {
        id: "slow",
        command: "exit 1",
        tier: "slow",
        describe: "end-to-end flows",
      },
    ]);
    const [, sibling] = projects as [TmpRepo, TmpRepo];
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const branch = runtime.paths.integrationBranch;
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        projects,
        "alpha",
        true,
      );
      await runChecksFor(runtime, file, ensured.path);
      // A concurrent landing moves the integration head after the task's
      // checks, so merge gates run fresh on a tree those checks never gated.
      commitOnBranch(
        sibling,
        branch,
        "concurrent.txt",
        "concurrent\n",
        "concurrent landing",
      );
      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "alpha"));

      const records = await runtime.store.listRecords();
      const merges = records.filter(
        (r) => r.slug === "alpha" && r.step === "merge",
      );
      expect(merges).toHaveLength(1);
      expect(merges[0]!.ok).toBe(true);
      expect(merges[0]!.checks?.map((c) => c.name)).toEqual(["fast"]);
      const checkNames = records.flatMap(
        (r) => r.checks?.map((c) => c.name) ?? [],
      );
      expect(checkNames).toContain("fast");
      expect(checkNames).not.toContain("slow");
    } finally {
      for (const project of projects) cleanupFlowRepo(project);
    }
  }, 60_000);

  it("runs no slow-tier gate on the baseline", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [
        { id: "fast", command: "true" },
        {
          id: "slow",
          command: "exit 1",
          tier: "slow",
          describe: "end-to-end flows",
        },
      ],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const commit = repo.git(["rev-parse", "HEAD"]).stdout.trim();
      const result = await checkBase(
        runtime.configs,
        runtime.store,
        repo.dir,
        "main",
        commit,
      );
      expect(result.ok).toBe(true);
      const baseline = (await runtime.store.listRecords()).find(
        (record) => record.step === "baseline",
      );
      expect(baseline?.checks?.map((c) => c.name)).toEqual(["fast"]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("keeps every untiered gate", () => {
    const gates = [{ id: "a" }, { id: "b", tier: "fast" as const }];
    expect(fastGates(gates)).toEqual(gates);
  });
});

describe("slow/fast mode rotation", () => {
  it("is off without a slowFastGate block", () => {
    expect(resolveSlowFastMode({})).toBe("off");
  });

  it("holds a single mode fixed", () => {
    expect(resolveSlowFastMode(runWith("steer"), "steer")).toBe("steer");
  });

  it("starts a list at its head and restarts after an unlisted record", () => {
    const run = runWith(["steer", "separate"]);
    expect(resolveSlowFastMode(run)).toBe("steer");
    expect(resolveSlowFastMode(run, "off")).toBe("steer");
    expect(resolveSlowFastMode(run, "separate")).toBe("steer");
  });

  it("resolves each of [off, steer, separate] in turn and records every launch", async () => {
    const root = makeTmp("factory-slowfast-");
    try {
      const store = createFolderStore(
        root,
        undefined,
        {},
        undefined,
        path.join(root, "records"),
      );
      const run = runWith(["off", "steer", "separate"]);
      const seen: SlowFastMode[] = [];
      for (let i = 0; i < 4; i++)
        seen.push(await recordSlowFastMode(store, run));
      expect(seen).toEqual(["off", "steer", "separate", "off"]);
      const recorded = (await store.listRecords())
        .filter((r) => r.step === "slow-fast-mode")
        .map((r) => r.slowFastMode);
      expect(recorded).toEqual(seen);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads only the latest slow-fast record, not the whole history", async () => {
    const root = makeTmp("factory-slowfast-");
    try {
      const store = createFolderStore(root, undefined, {});
      const run = runWith(["steer", "separate"]);
      await store.appendRecord(
        { iteration: 0, step: "other", round: 1, actor: "script" },
        { ok: true },
      );
      expect(await recordSlowFastMode(store, run)).toBe("steer");
      for (let i = 0; i < 10; i++)
        await store.appendRecord(
          { iteration: 0, step: "other", round: 1, actor: "script" },
          { ok: true },
        );
      const list = spyOn(store, "listRecords");
      try {
        expect(await recordSlowFastMode(store, run)).toBe("separate");
        expect(list).not.toHaveBeenCalled();
      } finally {
        list.mockRestore();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("records the mode of each of three consecutive launches", async () => {
    const goal = makeGoal({
      runYaml:
        DEFAULT_RUN_YAML + "slowFastGate:\n  mode: [off, steer, separate]\n",
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(goalOutcome({ summary: "progress" }));
          return fakeTurnResult(req);
        },
        { fallback: true },
      );
      scriptKernelRoleFallbacks(harness);
      for (let launch = 0; launch < 3; launch++)
        await runGoal({
          repo: goal.repo.dir,
          goal: "demo",
          iterations: 1,
          harnesses: { fake: harness },
          baseGates: false,
          priceSource: testPriceSource(goal.repo.dir),
        });
      const recorded = (
        await createFolderStore(
          goal.goalDir,
          undefined,
          {},
          undefined,
          goal.recordsDir,
        ).listRecords()
      )
        .filter((record) => record.step === "slow-fast-mode")
        .map((record) => record.slowFastMode);
      expect(recorded).toEqual(["off", "steer", "separate"]);
    } finally {
      cleanup(goal);
    }
  }, 60_000);

  it("records a repeated fixed mode on every launch", async () => {
    const root = makeTmp("factory-slowfast-");
    try {
      const store = createFolderStore(
        root,
        undefined,
        {},
        undefined,
        path.join(root, "records"),
      );
      await recordSlowFastMode(store, runWith("steer"));
      await recordSlowFastMode(store, runWith("steer"));
      expect(
        (await store.listRecords()).filter((r) => r.step === "slow-fast-mode"),
      ).toHaveLength(2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("records nothing without a slowFastGate block", async () => {
    const root = makeTmp("factory-slowfast-");
    try {
      const store = createFolderStore(
        root,
        undefined,
        {},
        undefined,
        path.join(root, "records"),
      );
      expect(await recordSlowFastMode(store, {} as RunConfig)).toBe("off");
      expect(await store.listRecords()).toHaveLength(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("factory validate slow/fast config", () => {
  const REPO = (tier: string) =>
    `baseBranch: main\ngates:\n  - { id: fast, command: "true" }\n  - { id: e2e, command: "true", tier: ${tier}, describe: end-to-end flows }\n`;

  it(
    "accepts tiered repo gates",
    withTmp(async (root) => {
      writeFile(root, ".factory/run.yaml", validRunConfig());
      const file = writeFile(root, ".factory/repo.yaml", REPO("slow"));
      const result = await runValidate(file);
      expect(result.err).toBe("");
      expect(result.code).toBe(0);
    }),
  );

  it(
    "rejects an unknown tier",
    withTmp(async (root) => {
      writeFile(root, ".factory/run.yaml", validRunConfig());
      const file = writeFile(root, ".factory/repo.yaml", REPO("glacial"));
      const result = await runValidate(file);
      expect(result.code).toBe(1);
      expect(result.err).toContain("tier");
    }),
  );

  const runYaml = (block: string) => validRunConfig() + block;

  it(
    "accepts a rotation list with a slow prompt",
    withTmp(async (root) => {
      const file = writeFile(
        root,
        ".factory/run.yaml",
        runYaml(
          "slowFastGate:\n  mode: [off, steer, separate]\n  slow: { prompt: run the e2e suite }\n",
        ),
      );
      const result = await runValidate(file);
      expect(result.err).toBe("");
      expect(result.code).toBe(0);
    }),
  );

  it(
    "rejects an unknown mode and a rotation holding one",
    withTmp(async (root) => {
      for (const mode of ["bogus", "[off, bogus]", "[]"]) {
        const file = writeFile(
          root,
          ".factory/run.yaml",
          runYaml(`slowFastGate:\n  mode: ${mode}\n`),
        );
        const result = await runValidate(file);
        expect(result.code).toBe(1);
        expect(result.err).toContain("slowFastGate");
      }
    }),
  );

  it(
    "rejects a rotation list that repeats a mode",
    withTmp(async (root) => {
      const file = writeFile(
        root,
        ".factory/run.yaml",
        runYaml("slowFastGate:\n  mode: [off, off, steer]\n"),
      );
      const result = await runValidate(file);
      expect(result.code).toBe(1);
      expect(result.err).toContain("slowFastGate");
    }),
  );
});

describe("QA slow-suite overlay", () => {
  const gates = [
    { id: "unit", command: "true" },
    {
      id: "gate-slow-a",
      command: "true",
      tier: "slow",
      describe: "fixture-description-a",
    },
    {
      id: "gate-slow-b",
      command: "true",
      tier: "slow",
      describe: "fixture-description-b",
    },
  ] as GateConfig[];

  function runtimeIn(mode: SlowFastMode, configured: GateConfig[]) {
    return {
      ...runtimeWith("/nowhere", configured),
      slowFastMode: mode,
    } as KernelRuntime;
  }

  /** The overlay partial as the machinery renders it for these slow gates. */
  function overlayFor(runtime: KernelRuntime): string {
    return builtinPrompts()
      .render("include/turn/qa-slow-overlay", {
        slow_gates: slowGatesText(runtime),
      })
      .trim();
  }

  function renderQa(vars: Record<string, string>): string {
    const prompts = builtinPrompts();
    const filled: Record<string, string> = {};
    for (const name of prompts.placeholders("qa")) filled[name] = "x";
    return prompts.render("qa", { ...filled, ...vars, last_call: "false" });
  }

  function qaFromSlowGates(runtime: KernelRuntime): string {
    return renderQa({ slow_gates: slowGatesText(runtime) });
  }

  it("lists every slow gate's id and description when the mode is not off", () => {
    for (const mode of ["steer", "separate"] as const) {
      const runtime = runtimeIn(mode, gates);
      const overlay = overlayFor(runtime);
      const text = qaFromSlowGates(runtime);
      expect(overlay).toContain("gate-slow-a");
      expect(overlay).toContain("fixture-description-a");
      expect(overlay).toContain("gate-slow-b");
      expect(overlay).toContain("fixture-description-b");
      expect(text).toContain(overlay);
      expect(text).not.toContain("unit");
    }
  });

  it("renders no overlay when the mode is off", () => {
    const text = qaFromSlowGates(runtimeIn("off", gates));
    expect(text).not.toContain(overlayFor(runtimeIn("steer", gates)));
    expect(text).not.toContain("fixture-description");
    // The empty partial's own heading must not leak either.
    expect(text).not.toContain(
      builtinPrompts()
        .render("include/turn/qa-slow-overlay", { slow_gates: "" })
        .trim(),
    );
  });

  it("renders no overlay when no slow gate exists", () => {
    const text = qaFromSlowGates(runtimeIn("steer", [gates[0]!]));
    expect(text).toBe(qaFromSlowGates(runtimeIn("off", [gates[0]!])));
    expect(text).not.toContain(
      builtinPrompts()
        .render("include/turn/qa-slow-overlay", { slow_gates: "" })
        .trim(),
    );
  });

  it("promptVars carries the resolved mode's slow gates into the qa prompt", () => {
    const flow = {
      steps: [{ id: "qa", prompt: "qa", alias: "qa", qa: true }],
    } as never;
    const task = { slug: "a", kind: "development" } as never;
    const varsFor = (mode: SlowFastMode) =>
      promptVars(
        {
          ...runtimeIn(mode, gates),
          prompts: builtinPrompts(),
          store: {
            goalDir: "/nowhere",
            pathOf: () => "/nowhere/class.yaml",
            tasks: { path: (slug: string) => `/tasks/${slug}.md` },
            records: { checksLog: () => "/logs/checks" },
          },
          configs: { repo: { setup: [], gates }, process: { taskTypes: {} } },
        } as unknown as KernelRuntime,
        task,
        "/wt",
        [],
        1,
        flow,
        undefined,
        "qa",
      );
    const steer = renderQa(varsFor("steer"));
    expect(steer).toContain("gate-slow-a");
    expect(steer).toContain("fixture-description-a");
    expect(steer).toContain("gate-slow-b");
    expect(steer).toContain("fixture-description-b");
    expect(steer).toContain(overlayFor(runtimeIn("steer", gates)));
    const off = renderQa(varsFor("off"));
    expect(off).not.toContain("fixture-description");
    expect(off).not.toContain(overlayFor(runtimeIn("steer", gates)));
  });
});
