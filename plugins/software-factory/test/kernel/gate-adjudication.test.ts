import { describe, expect, it } from "bun:test";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { derive } from "../../src/kernel/derive.js";
import { settleGateAdjudications } from "../../src/kernel/gate-adjudication-settle.js";
import { STOPPED_TASK_SETTLER_STEP } from "../../src/kernel/pending-signal.js";
import type {
  FlowDefinition,
  GateAdjudication,
  KernelRuntime,
  StepRecord,
  TaskFile,
} from "../../src/kernel/types.js";
import { implement, redCheck } from "./derive-builders.js";
import { rec, script, task } from "./helpers.js";
import { redFindingsCheck } from "./repair-fixtures.js";

const TEST_FILE = "suite/a.test.ts";

const FLOWS: Record<string, FlowDefinition> = {
  "implement-review": {
    steps: [
      { id: "implement", prompt: "implementer", alias: "implementer" },
      {
        id: "review",
        prompt: "reviewer",
        alias: "reviewer",
        review: true,
        deliverable: "verdict",
      },
    ],
  },
};

function decideWith(
  seq: number,
  verdict: "approve" | "changes" | "reject",
  gateAdjudications: GateAdjudication[],
): StepRecord {
  return rec(seq, {
    step: STOPPED_TASK_SETTLER_STEP,
    outcome: {
      ending: { ending: "integrate" },
      summary: `decided ${verdict}`,
      concerns: [],
      forward: [],
      verdict,
      gateAdjudications,
    },
  });
}

const flakyUnit: GateAdjudication = {
  gate: "unit",
  test: TEST_FILE,
  disposition: "flaky",
  evidence: "passed on retry under no load",
};

describe("gate adjudication derivation", () => {
  it("sends the first charged red to the settler instead of a blind fix round", () => {
    const state = derive([task("a")], [implement(1), redCheck(2)]);
    expect(state.tasks.a!.phase).toBe("stopped-task-settler");
    expect(state.tasks.a!.gateFix).toBeUndefined();
    expect(state.tasks.a!.pendingSignal).toEqual({
      kind: "gates",
      evidence: "task checks red on first run: unit",
    });
  });

  it("replays a legacy first-red fix sequence exactly as before the settler-first rule", () => {
    // Records written under the old rule: the first red went straight to a
    // gate fix round, so an implement fix turn follows it with no settler
    // record in between. The derivation must not strand such a task.
    const state = derive(
      [task("a")],
      [
        implement(1, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
        redCheck(2),
        implement(3, 1, { tree: "tree-2", commit: "c2", base: "c0" }),
        redCheck(4),
      ],
    );
    expect(state.tasks.a!.phase).toBe("implement");
    expect(state.tasks.a!.gateFix).toBe(true);
    expect(state.tasks.a!.pendingSignal).toBeUndefined();
    expect(state.tasks.a!.park).toBeUndefined();
  });

  it("advances past reds a settler confirms as flaky", () => {
    const state = derive(
      [task("a")],
      [
        implement(1),
        redFindingsCheck(2),
        decideWith(3, "approve", [flakyUnit]),
      ],
    );
    expect(state.tasks.a!.phase).toBe("qa");
    expect(state.tasks.a!.pendingSignal).toBeUndefined();
    expect(state.tasks.a!.gateFix).toBeUndefined();
    expect(state.tasks.a!.park).toBeUndefined();
  });

  it("sends reds a settler calls broken-by-task to a fix round", () => {
    const state = derive(
      [task("a")],
      [
        implement(1),
        redFindingsCheck(2),
        decideWith(3, "changes", [
          { ...flakyUnit, disposition: "broken-by-task" },
        ]),
      ],
    );
    expect(state.tasks.a!.phase).toBe("implement");
    expect(state.tasks.a!.gateFix).toBe(true);
    expect(state.tasks.a!.pendingSignal).toBeUndefined();
  });

  it("lets a later red pass on the settler adjudications already in the window", () => {
    const state = derive(
      [task("a")],
      [
        implement(1, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
        redFindingsCheck(2),
        decideWith(3, "changes", [flakyUnit]),
        implement(4, 1, { tree: "tree-2", commit: "c2", base: "c0" }),
        redFindingsCheck(5),
      ],
    );
    expect(state.tasks.a!.phase).toBe("qa");
    expect(state.tasks.a!.gateFix).toBeUndefined();
    expect(state.tasks.a!.pendingSignal).toBeUndefined();
    expect(state.tasks.a!.park).toBeUndefined();
  });
});

/** An in-memory runtime over fixed records; written tasks are captured. */
function fakeRuntime(
  records: StepRecord[],
  initial: TaskFile[] = [task("a")],
  shared?: { tasks: TaskFile[]; files: Map<string, string> },
) {
  const written: TaskFile[] = [];
  const all = shared?.tasks ?? [...initial];
  const files = shared?.files ?? new Map<string, string>();
  const runtime = {
    store: {
      goalDir: "/gate-adjudication-goal",
      recordsDir: "/gate-adjudication-records",
      listTasks: async () => [...all],
      listRecords: async () => [...records],
      readFile: async (rel: string) => files.get(rel) ?? null,
      writeFile: async (path: string, content: string) => {
        files.set(path, content);
      },
      tasks: {
        write: async (file: TaskFile) => {
          const existing = all.findIndex((t) => t.slug === file.slug);
          if (existing >= 0) all[existing] = file;
          else all.push(file);
          written.push(file);
        },
      },
    },
    configs: {
      repo: { gates: [] },
      process: {
        flows: FLOWS,
        taskTypes: {
          [CICD_REPAIR_TYPE]: {
            flow: "implement-review",
            kind: "development",
          },
        },
      },
    },
  } as unknown as KernelRuntime;
  return { runtime, written, all, files };
}

describe("settleGateAdjudications", () => {
  it("opens one urgent repair task for a settler-confirmed flaky gate, once", async () => {
    const records = [
      implement(1),
      redFindingsCheck(2),
      decideWith(3, "approve", [flakyUnit]),
    ];
    const { runtime, written } = fakeRuntime(records);
    const snapshot = derive([task("a")], records, FLOWS);

    await settleGateAdjudications(runtime, snapshot);
    expect(written).toHaveLength(1);
    expect(written[0]!.type).toBe(CICD_REPAIR_TYPE);
    expect(written[0]!.source).toBe("gate-adjudication 3");
    expect(written[0]!.title).toBe(
      "Repair or quarantine the CI/CD problem (flaky)",
    );
    expect(written[0]!.body).toContain(TEST_FILE);
    expect(written[0]!.body).toContain("passed on retry under no load");

    await settleGateAdjudications(runtime, snapshot);
    expect(written).toHaveLength(1);
  });

  it("opens nothing for a broken-by-task adjudication", async () => {
    const records = [
      implement(1),
      redFindingsCheck(2),
      decideWith(3, "changes", [
        { ...flakyUnit, disposition: "broken-by-task" },
      ]),
    ];
    const { runtime, written } = fakeRuntime(records);
    await settleGateAdjudications(runtime, derive([task("a")], records, FLOWS));
    expect(written).toHaveLength(0);
  });

  it("opens one repair for the judged failure while the other stays red", async () => {
    const records = [
      implement(1),
      redFindingsCheck(2, ["unit", "lint"]),
      decideWith(3, "approve", [flakyUnit]),
    ];
    const { runtime, written } = fakeRuntime(records);
    const snapshot = derive([task("a")], records, FLOWS);
    expect(snapshot.tasks.a!.phase).toBe("implement");
    expect(snapshot.tasks.a!.gateFix).toBe(true);
    await settleGateAdjudications(runtime, snapshot);
    expect(written).toHaveLength(1);
    expect(written[0]!.body).toContain(TEST_FILE);
    expect(written[0]!.body).toContain("unit");
  });

  it("opens a failing repair for a reviewer-confirmed pre-existing gate", async () => {
    const records = [
      implement(1),
      script(2, {
        step: "checks",
        ok: false,
        checks: [
          {
            name: "lint",
            ok: false,
            summary: "exit 1",
            output: "stale lint",
            fingerprint: "fp-lint",
            attribution: "inherited",
          },
          {
            name: "unit",
            ok: false,
            summary: "pass",
            output: "",
            fingerprint: "fp-unit",
          },
        ],
      }),
      rec(3, {
        step: "review",
        outcome: {
          ending: { ending: "integrate" },
          summary: "reviewed",
          concerns: [],
          forward: [],
          verdict: "approve",
          gateAdjudications: [
            {
              gate: "lint",
              disposition: "pre-existing",
              evidence: "same lint failure on the base tree",
            },
          ],
        },
      }),
    ];
    const { runtime, written } = fakeRuntime(records);
    await settleGateAdjudications(runtime, derive([task("a")], records, FLOWS));
    expect(written).toHaveLength(1);
    expect(written[0]!.source).toBe("gate-adjudication 3");
    expect(written[0]!.title).toBe(
      "Repair or quarantine the CI/CD problem (failing)",
    );
  });

  it("opens cicd-repair-2 with its own brief for a different failure during an open repair", async () => {
    const records = [
      implement(1),
      redFindingsCheck(2),
      decideWith(3, "approve", [flakyUnit]),
    ];
    const open = {
      ...task("cicd-repair-1"),
      type: CICD_REPAIR_TYPE,
      source: "cicd-concern 7",
    };
    const { runtime, written, all } = fakeRuntime(records, [task("a"), open]);
    await settleGateAdjudications(
      runtime,
      derive([task("a"), open], records, FLOWS),
    );
    expect(written).toHaveLength(1);
    expect(written[0]!.slug).toBe("cicd-repair-2");
    expect(written[0]!.type).toBe(CICD_REPAIR_TYPE);
    expect(written[0]!.source).toBe("gate-adjudication 3");
    expect(written[0]!.title).toBe(
      "Repair or quarantine the CI/CD problem (flaky)",
    );
    expect(written[0]!.body).toContain(TEST_FILE);
    expect(written[0]!.body).toContain("passed on retry under no load");
    expect(all.map((t) => t.slug)).toEqual([
      "a",
      "cicd-repair-1",
      "cicd-repair-2",
    ]);
  });

  it("opens nothing when the landed merge tree no longer has the adjudicated red", async () => {
    const records = [
      implement(1),
      redFindingsCheck(2),
      decideWith(3, "approve", [flakyUnit]),
      script(4, {
        step: "merge",
        ok: true,
        checks: [
          {
            name: "unit",
            ok: true,
            summary: "pass",
            output: "",
            fingerprint: "fp-unit",
          },
        ],
      }),
    ];
    const { runtime, written } = fakeRuntime(records);
    await settleGateAdjudications(runtime, derive([task("a")], records, FLOWS));
    expect(written).toHaveLength(0);
  });

  it("still opens a repair when the landed merge tree still has the adjudicated red", async () => {
    const records = [
      implement(1),
      redFindingsCheck(2),
      decideWith(3, "approve", [flakyUnit]),
      script(4, {
        step: "merge",
        ok: true,
        checks: [
          {
            name: "unit",
            ok: false,
            summary: `1 failing: ${TEST_FILE} > times out`,
            output: `${TEST_FILE} > times out`,
            fingerprint: "fp-unit",
          },
        ],
      }),
    ];
    const { runtime, written } = fakeRuntime(records);
    await settleGateAdjudications(runtime, derive([task("a")], records, FLOWS));
    expect(written).toHaveLength(1);
  });

  it("opens nothing when the landing flagged a dropped implement diff", async () => {
    const records = [
      implement(1),
      redFindingsCheck(2),
      decideWith(3, "approve", [flakyUnit]),
      script(4, {
        step: "merge",
        ok: false,
        droppedDiff: ["suite/a.test.ts"],
      }),
    ];
    const { runtime, written } = fakeRuntime(records);
    await settleGateAdjudications(runtime, derive([task("a")], records, FLOWS));
    expect(written).toHaveLength(0);
  });

  it("opens one repair covering every adjudicated gate in a multi-red review", async () => {
    const secondAdjudication: GateAdjudication = {
      gate: "unit",
      test: "suite/b.test.ts",
      disposition: "flaky",
      evidence: "passed on retry too",
    };
    const multiRedCheck = script(2, {
      step: "checks",
      ok: false,
      checks: [
        {
          name: "unit",
          ok: false,
          summary: "2 failing",
          output: `${TEST_FILE}\nsuite/b.test.ts`,
          fingerprint: "fp-unit",
        },
      ],
    });
    const reviewWith = (gateAdjudications: GateAdjudication[]) =>
      rec(3, {
        step: "review",
        outcome: {
          ending: { ending: "integrate" },
          summary: "reviewed",
          concerns: [],
          forward: [],
          verdict: "approve",
          gateAdjudications,
        },
      });
    const records = [
      implement(1),
      multiRedCheck,
      reviewWith([flakyUnit, secondAdjudication]),
    ];
    const { runtime, written } = fakeRuntime(records);
    await settleGateAdjudications(runtime, derive([task("a")], records, FLOWS));
    expect(written).toHaveLength(1);
    expect(written[0]!.body).toContain(TEST_FILE);
    expect(written[0]!.body).toContain("passed on retry under no load");
    expect(written[0]!.body).toContain("suite/b.test.ts");
    expect(written[0]!.body).toContain("passed on retry too");
    expect(written[0]!.body).toContain("/gate-adjudication-records");
  });
});

describe("settleGateAdjudications on landed-tree evidence", () => {
  it("still opens a repair when the landed merge checks never judged the adjudicated gate", async () => {
    const records = [
      implement(1),
      redFindingsCheck(2),
      decideWith(3, "approve", [flakyUnit]),
      script(4, {
        step: "merge",
        ok: true,
        checks: [
          {
            name: "lint",
            ok: true,
            summary: "pass",
            output: "",
            fingerprint: "fp-lint",
          },
        ],
      }),
    ];
    const { runtime, written } = fakeRuntime(records);
    await settleGateAdjudications(runtime, derive([task("a")], records, FLOWS));
    expect(written).toHaveLength(1);
  });

  it("still opens a repair when the dropped-diff merge record precedes the adjudicator", async () => {
    const records = [
      implement(1),
      script(2, {
        step: "merge",
        ok: false,
        droppedDiff: ["suite/a.test.ts"],
      }),
      redFindingsCheck(3),
      decideWith(4, "approve", [flakyUnit]),
    ];
    const { runtime, written } = fakeRuntime(records);
    await settleGateAdjudications(runtime, derive([task("a")], records, FLOWS));
    expect(written).toHaveLength(1);
  });
});
