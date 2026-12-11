import { describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  briefConcernIds,
  openConcernLines,
} from "../../src/kernel/plan-check-concerns.js";
import { raisedRecord } from "./concerns-funnel-helpers.js";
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
      closedSeq: 3,
    },
  ];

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
});
