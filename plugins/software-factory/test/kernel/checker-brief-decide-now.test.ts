import { describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import { openConcerns } from "../../src/kernel/context-pack.js";
import { validatePlanCheck } from "../../src/kernel/plan-check.js";
import { CONCERN_TURN_BATCH } from "../../src/kernel/pm/holds.js";
import type { State } from "../../src/kernel/types.js";
import { outcome } from "./test-env.js";
import {
  briefConcernIds,
  openConcernLines,
} from "../../src/kernel/plan-check-concerns.js";
import { raisedRecord } from "./concern-fixtures.js";
import { task } from "./helpers.js";

describe("checker decide-now brief", () => {
  const A = {
    kind: "risk",
    calibration: "architect",
    text: "auth leaks across layers",
  };
  const B = {
    kind: "risk",
    calibration: "architect",
    text: "billing retries lose the head",
  };
  const C = {
    kind: "risk",
    calibration: "architect",
    text: "goal check skips a round",
  };
  const D = {
    kind: "risk",
    calibration: "architect",
    text: "folded local helper",
  };
  const E = {
    kind: "risk",
    calibration: "architect",
    text: "closed stale note",
  };
  const A_ID = recordedConcernId(A);
  const B_ID = recordedConcernId(B);
  const C_ID = recordedConcernId(C);
  const D_ID = recordedConcernId(D);
  const E_ID = recordedConcernId(E);
  const records = [
    raisedRecord(1, "epic-auth", A),
    raisedRecord(2, "closed", E),
    raisedRecord(3, "epic-billing", B),
    raisedRecord(4, "goal", C),
    raisedRecord(5, "folded", D),
  ];
  const tasks = [
    task("epic-auth", { epic: "auth" }),
    task("epic-billing", { epic: "billing" }),
    task("goal"),
    task("folded", { concerns: [D_ID] }),
  ];
  const holds = [
    {
      steer: E_ID,
      slugs: [],
      goal: false,
      closed: "already fixed",
    },
  ];
  const risk = (text: string) =>
    ({ kind: "risk", calibration: "architect", text }) as const;
  const blockingState = {
    tasks: { follower: { status: "pending", deps: ["alpha"] } },
  } as unknown as State;
  function crowded() {
    const older = Array.from({ length: 27 }, (_, i) => risk(`older risk ${i}`));
    const blocking = risk("blocking risk newest");
    return {
      crowdedRecords: [
        ...older.map((concern, i) => raisedRecord(i + 1, "solo", concern)),
        raisedRecord(28, "alpha", blocking),
      ],
      blockingId: recordedConcernId(blocking),
      heldBackId: recordedConcernId(older[24]!),
    };
  }

  it("grows from A to A+B+C and ignores a folded D and closed E", () => {
    const aOnly = openConcernLines([records[0]!], tasks, []);
    const abc = openConcernLines(
      [records[0]!, records[2]!, records[3]!],
      tasks,
      [],
    );
    const withDAndE = openConcernLines(records, tasks, holds);
    expect(Buffer.byteLength(abc)).toBeGreaterThan(Buffer.byteLength(aOnly));
    expect(withDAndE).toEqual(abc);
  });

  it("keeps goal-level concerns in every epic brief but not another epic's", () => {
    const auth = [...briefConcernIds(records, tasks, holds, "auth")];
    expect(auth).toContain(A_ID);
    expect(auth).toContain(C_ID);
    expect(auth).not.toContain(B_ID);
    expect(new Set(auth)).toEqual(new Set([A_ID, C_ID]));
    const billing = [...briefConcernIds(records, tasks, holds, "billing")];
    expect(billing).toContain(B_ID);
    expect(billing).not.toContain(A_ID);
  });

  it("keeps goal-level debts in an epic brief but not another epic's", () => {
    const debtRecords = [
      raisedRecord(1, "epic-auth", {
        kind: "debt",
        calibration: "architect",
        text: "auth debt text alpha",
        id: "r1#0",
      }),
      raisedRecord(2, "epic-billing", {
        kind: "debt",
        calibration: "architect",
        text: "billing debt text beta",
        id: "r2#0",
      }),
      raisedRecord(3, "goal", {
        kind: "debt",
        calibration: "architect",
        text: "goal debt text gamma",
        id: "r3#0",
      }),
    ];
    const auth = openConcernLines(debtRecords, tasks, [], "auth");
    expect(auth).toContain("auth debt text alpha");
    expect(auth).toContain("goal debt text gamma");
    expect(auth).not.toContain("billing debt text beta");
  });

  it("lists a blocking concern ahead of older ones and states the held-back count", () => {
    const { crowdedRecords, blockingId, heldBackId } = crowded();
    const lines = openConcernLines(
      crowdedRecords,
      tasks,
      [],
      undefined,
      blockingState,
    );
    const listed = [...lines.matchAll(/^- (\S+) \[/gm)].map(
      (match) => match[1],
    );
    expect(listed[0]).toBe(blockingId);
    expect(listed).toHaveLength(CONCERN_TURN_BATCH);
    expect(lines).toMatch(/\b3 more\b/);
    expect(listed).not.toContain(heldBackId);
    expect(
      briefConcernIds(crowdedRecords, tasks, [], undefined, blockingState),
    ).not.toContain(heldBackId);
    expect(openConcerns(crowdedRecords, tasks, []).map((c) => c.id)).toContain(
      heldBackId,
    );
  });

  it("refuses a report naming a held-back concern and accepts a listed one", () => {
    const { crowdedRecords, blockingId, heldBackId } = crowded();
    const known = briefConcernIds(
      crowdedRecords,
      tasks,
      [],
      undefined,
      blockingState,
    );
    const plan = "# Plan\n\n- beta — Beta.\n";
    const report = (id: string) =>
      outcome({
        planCheck: {
          verdict: "progress",
          evidence: [],
          followUps: [{ kind: "amend", slug: "beta", reason: "retry" }],
          concerns: [{ id, action: "resolve", reason: "checked" }],
        },
      });
    expect(validatePlanCheck([plan], report(heldBackId), known)).toEqual([
      `concern id "${heldBackId}" is not in the brief's concern list; name an id from the brief's list`,
    ]);
    expect(validatePlanCheck([plan], report(blockingId), known)).toEqual([]);
  });

  it("batches an epic checker over its own audience only", () => {
    const auth = [risk("auth crowd one"), risk("auth crowd two")];
    const goal = risk("goal crowd one");
    const billing = Array.from({ length: 30 }, (_, i) =>
      risk(`billing crowd ${i}`),
    );
    const epicRecords = [
      ...auth.map((concern, i) => raisedRecord(i + 1, "epic-auth", concern)),
      raisedRecord(3, "goal", goal),
      ...billing.map((concern, i) =>
        raisedRecord(i + 4, "epic-billing", concern),
      ),
    ];
    expect(briefConcernIds(epicRecords, tasks, [], "auth")).toEqual(
      new Set([...auth, goal].map((concern) => recordedConcernId(concern))),
    );
    expect(
      briefConcernIds(epicRecords, tasks, [], undefined, blockingState).size,
    ).toBe(CONCERN_TURN_BATCH);
    expect(
      openConcernLines(epicRecords, tasks, [], undefined, blockingState),
    ).toMatch(/\b8 more\b/);
  });

  it("shares one batch between concerns and debts", () => {
    const mixedRecords = Array.from({ length: 30 }, (_, i) => {
      const seq = i + 1;
      return raisedRecord(
        seq,
        "goal",
        seq % 2 === 1
          ? risk(`mixed risk ${seq}`)
          : {
              kind: "debt",
              calibration: "architect",
              text: `mixed debt ${seq}`,
              id: `r${seq}#0`,
            },
      );
    });
    const lines = openConcernLines(mixedRecords, tasks, []);
    expect(briefConcernIds(mixedRecords, tasks, []).size).toBe(13);
    expect(lines).toContain("mixed debt 24");
    expect(lines).toContain("mixed risk 25");
    expect(lines).not.toContain("mixed debt 30");
    expect(lines).not.toContain("mixed risk 29");
    expect(lines).toMatch(/\b5 more\b/);
  });
});
