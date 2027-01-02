import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type {
  CheckAttribution,
  CheckResult,
} from "../../src/core/checks/types.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  type FakeHarness,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import {
  type BaseGateState,
  preexistingRed,
} from "../../src/kernel/baseline.js";
import { derive } from "../../src/kernel/derive.js";
import { reduceTask } from "../../src/kernel/derive/task-reduce.js";
import { promptVars } from "../../src/kernel/flow-context-vars.js";
import { preflight } from "../../src/kernel/preflight.js";
import { finishChecks, startChecks } from "../../src/kernel/record.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { FlowDefinition, StepRecord } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  cause,
  checksRecord,
  promptVarsRuntime,
  rec,
  script,
  task,
} from "./helpers.js";
import { shippedFlow } from "./shipped-flows.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

function check(
  name: string,
  ok: boolean,
  patch: Partial<CheckResult> = {},
): CheckResult {
  return {
    name,
    ok,
    summary: ok ? "pass" : "exit 1",
    output: ok ? "" : `${name} failed`,
    fingerprint: `fp-${name}`,
    ...(ok ? {} : { details: { findingSource: "log" as const } }),
    ...patch,
  };
}

function red(
  name: string,
  attribution: CheckAttribution,
  patch: Partial<CheckResult> = {},
): CheckResult {
  return check(name, false, { attribution, ...patch });
}

function implement(seq: number, tree = "tree-1"): StepRecord {
  return rec(seq, {
    step: "implement",
    round: 1,
    tree,
    commit: `c${seq}`,
    base: "c0",
    startedAt: new Date(seq).toISOString(),
    outcome: {
      ending: { ending: "integrate" },
      summary: "implemented",
      concerns: [],
      forward: [],
    },
  });
}

/** A flow whose red target allows no fix, so the first red parks. */
const ONE_FIX_FLOW: FlowDefinition = {
  steps: [
    { id: "implement", prompt: "implementer", alias: "implementer" },
    { id: "review", prompt: "reviewer", alias: "reviewer", review: true },
  ],
  on: {
    red: {
      id: "implement",
      prompt: "implementer",
      alias: "implementer",
      changes: { max: 0 },
    },
  },
};

/** The base run every stamping check is matched against. */
const STAMP_BASE: BaseGateState = {
  commit: "base",
  ok: false,
  checks: [
    check("unit", false, { output: "(fail) suite > old case [0.1ms]" }),
    check("lint", false, { output: "lint error on line 3" }),
    check("quiet", false, { output: "" }),
  ],
};

function stampRunChecks(): CheckResult[] {
  return [
    // The same gate, one inherited signature and one of the task's own.
    check("unit", false, {
      output:
        "(fail) suite > old case [0.2ms]\n(fail) suite > new case [0.2ms]",
    }),
    check("lint", false, { output: "lint error on line 3" }),
    // A silent red gate offers only its name: the base name decides it.
    check("quiet", false, { output: "" }),
    check("freshQuiet", false, { output: "" }),
    check("readme", true),
    check("boot", false, {
      summary: "timed out after 900s",
      details: { kind: "infra", cause: "timed out after 900s" },
    }),
  ];
}

/** Closes a real checks record over the stamped fixture. */
async function stampedChecks(): Promise<StepRecord> {
  const root = makeTmp("factory-stamp-");
  const store = createFolderStore(path.join(root, "goal"), undefined, {});
  try {
    await store.ensureLayout();
    const gate = await startChecks(store, {
      iteration: 1,
      slug: "a",
      round: 1,
    });
    return await finishChecks(gate, stampRunChecks(), {
      preexisting: preexistingRed(STAMP_BASE),
    });
  } finally {
    removeTreeSync(root);
  }
}

describe("checks attribution stamp", () => {
  it("stamps each failing check new or inherited from the preexisting set", async () => {
    const done = await stampedChecks();
    const stamped = new Map(
      (done.checks ?? []).map((entry) => [entry.name, entry]),
    );
    expect(done.ok).toBe(false);
    expect(stamped.get("unit")!.attribution).toBe("new");
    expect(stamped.get("lint")!.attribution).toBe("inherited");
    expect(stamped.get("quiet")!.attribution).toBe("inherited");
    expect(stamped.get("freshQuiet")!.attribution).toBe("new");
    // A green check and an infra red are never attributed to the task.
    expect(stamped.get("readme")!.attribution).toBeUndefined();
    expect(stamped.get("boot")!.attribution).toBeUndefined();
  });

  it("keeps an older record's reading: every red it holds is charged", () => {
    const reds = [check("package", false), check("typecheck", false)];
    const reduction = derive(
      [task("a")],
      [
        implement(1),
        checksRecord(2, reds),
        implement(3, "tree-2"),
        checksRecord(4, reds),
      ],
      { "implement-review": ONE_FIX_FLOW },
    );
    expect(reduction.tasks.a!.park).toBeUndefined();
    expect(reduction.tasks.a!.pendingSignal).toEqual({
      kind: "gates",
      evidence: "task checks red after 1 fix turn: package, typecheck",
    });
  });
});

describe("a stamped record still charges a new failure", () => {
  it("charges a new failure under an already-red gate", () => {
    const reds = [red("package", "inherited"), red("unit", "new")];
    const first = reduceTask(
      task("a"),
      [implement(1), checksRecord(2, reds)],
      ONE_FIX_FLOW,
    );
    expect(first.phase).toBe("implement");
    expect(first.gateFix).toBe(true);
    expect(first.pendingSignal).toBeUndefined();

    const parked = reduceTask(
      task("a"),
      [
        implement(1),
        checksRecord(2, reds),
        implement(3, "tree-2"),
        checksRecord(4, reds),
      ],
      ONE_FIX_FLOW,
    );
    expect(parked.phase).toBe("stopped-task-settler");
    expect(parked.park).toBeUndefined();
    expect(parked.pendingSignal).toEqual({
      kind: "gates",
      evidence: "task checks red after 1 fix turn: unit",
    });
  });
});

describe("a stamped record keeps a non-task red out of the fix", () => {
  it("keeps an infra red off gateFix and never parks as gate could not start, ignoring the inherited red", () => {
    const reduction = reduceTask(
      task("a"),
      [
        implement(1),
        checksRecord(2, [
          red("package", "inherited"),
          check("boot", false, {
            summary: "exit 127",
            details: { kind: "infra", cause: "exit 127" },
          }),
        ]),
      ],
      ONE_FIX_FLOW,
    );
    expect(reduction.phase).toBe("checks");
    expect(reduction.gateFix).toBeFalsy();
    expect(reduction.park).toBeUndefined();
  });

  it("blocks a merge on a new failure under an already-red merge gate", () => {
    const mergeRed = script(3, {
      step: "merge",
      ok: false,
      cause: cause("gates: unit"),
      checks: [red("package", "inherited"), red("unit", "new")],
      startedAt: new Date(3).toISOString(),
    });
    const reduction = reduceTask(
      task("a", { flow: "just-implement" }),
      [
        implement(1),
        script(2, { step: "checks", ok: true, checks: [] }),
        mergeRed,
      ],
      shippedFlow("just-implement"),
    );
    expect(reduction.phase).toBe("implement");
    expect(reduction.gateFix).toBe(true);
    expect(reduction.park).toBeUndefined();
  });
});

describe("the fix ask reads the close-time attribution", () => {
  it("names only the task's own red, not the inherited gate", () => {
    const records = [
      implement(1),
      checksRecord(2, [
        red("package", "inherited"),
        red("typecheck", "new", { output: "TS2322: bad type" }),
      ]),
    ];
    const vars = promptVars(
      promptVarsRuntime(),
      task("a"),
      "/worktree",
      records,
      1,
      shippedFlow("implement-review"),
      undefined,
      "implement",
    );
    expect(vars.findings).toContain("### typecheck: exit 1");
    expect(vars.findings).not.toContain("### package");
  });
});

/** The implement turns of the dispatch scenario: writes a large file, then keeps it through the cleanliness follow-up. */
function scriptImplementTurns(harness: FakeHarness, prompts: string[]): void {
  harness.script(
    (req, ctx) => {
      prompts.push(promptWithFolder(req));
      fs.writeFileSync(
        path.join(req.cwd!, "big.ts"),
        Buffer.alloc(1024 * 1024 + 16, "x"),
      );
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "added the benchmark fixture",
          changeSummary: "add big.ts fixture",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "implement" }) },
  );
  harness.script(
    (req, ctx) => {
      prompts.push(promptWithFolder(req));
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "kept the benchmark fixture",
          changeSummary: "keep big.ts fixture",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "implement" }) },
  );
}

/** The landed run's shape: one cleanliness follow-up, inherited red stamped, no park, one merge. */
function expectLandedRun(prompts: string[], records: StepRecord[]): void {
  expect(prompts).toHaveLength(2);
  const taskRecords = records.filter((record) => record.slug === "task");
  const cleanliness = taskRecords.filter(
    (record) => record.step === "cleanliness",
  );
  expect(cleanliness).toHaveLength(1);
  expect(cleanliness[0]!.ok).toBe(false);
  expect(cleanliness[0]!.checks?.[0]?.output).toContain("big.ts");
  const checks = taskRecords.filter((record) => record.step === "checks");
  expect(checks).toHaveLength(1);
  expect(checks[0]!.ok).toBe(true);
  expect(
    checks[0]!
      .checks!.filter((entry) => !entry.ok)
      .map((entry) => [entry.name, entry.attribution]),
  ).toEqual([["package", "inherited"]]);
  expect(taskRecords.filter((record) => record.step === "park")).toEqual([]);
  expect(
    taskRecords.filter(
      (record) => record.step === "merge" && record.ok === true,
    ),
  ).toHaveLength(1);
}

describe("inherited red attribution on a dispatch run", () => {
  it("lands after one cleanliness follow-up despite the red base gate and a large file", async () => {
    const prompts: string[] = [];
    let pre: Awaited<ReturnType<typeof preflight>> | undefined;
    await runDispatchScenario({
      repo: { gates: [{ id: "package", command: "test -f fixed.txt" }] },
      tasks: [task("task", { flow: "just-implement", scope: ["big.ts"] })],
      script: (harness) => {
        scriptImplementTurns(harness, prompts);
      },
      prime: async (runtime) => {
        pre = await preflight({
          configs: runtime.configs,
          paths: runtime.paths,
          store: runtime.store,
          harnesses: runtime.harnesses,
        });
      },
      assert: async ({ records }) => {
        expect((await pre!.base)?.ok).toBe(false);
        expectLandedRun(prompts, records);
      },
    });
  });
});
