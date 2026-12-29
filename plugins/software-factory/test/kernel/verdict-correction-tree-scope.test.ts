import { describe, expect, it } from "bun:test";
import { derive } from "../../src/kernel/derive.js";
import type { StepRecord } from "../../src/kernel/types.js";
import {
  doneCheck,
  qaRecord,
  review,
  settlerVerdict,
} from "./derive-builders.js";
import { rec, script, task } from "./helpers.js";

const flow = {
  "implement-review": {
    steps: [
      { id: "implement", prompt: "implementer", alias: "implementer" },
      { id: "review", prompt: "reviewer", alias: "reviewer", review: true },
    ],
  },
} as any;

const qaFlow = {
  "implement-qa-review": {
    steps: [
      { id: "implement", prompt: "implementer", alias: "implementer" },
      { id: "qa", prompt: "qa", alias: "qa", qa: true },
      {
        id: "review",
        prompt: "reviewer",
        alias: "reviewer",
        review: true,
      },
    ],
  },
} as any;

function implement(seq: number, tree: string, round = 1): StepRecord {
  return rec(seq, {
    step: "implement",
    round,
    tree,
    commit: `c${seq}`,
    base: "c0",
    outcome: {
      ending: { ending: "integrate" },
      summary: "implemented",
      concerns: [],
      forward: [],
    },
  });
}

function greenChecks(seq: number, tree: string): StepRecord {
  return { ...doneCheck(seq), tree };
}

function checksRed(seq: number): StepRecord {
  return script(seq, {
    step: "checks",
    ok: false,
    checks: [
      {
        name: "gate",
        ok: false,
        summary: "exit 1",
        output: "boom",
        fingerprint: "gate",
      },
    ],
    startedAt: new Date(seq).toISOString(),
  });
}

function reviewApprove(seq: number, tree: string, round = 1): StepRecord {
  return {
    ...review(seq, "approve", round),
    tree,
    commit: `c${seq}`,
  };
}

function reviewChanges(seq: number, tree: string, round = 1): StepRecord {
  return {
    ...review(seq, "changes", round),
    tree,
    commit: `c${seq}`,
  };
}

function stateOf(records: StepRecord[]) {
  return derive([task("a")], records, flow).tasks.a!;
}

function qaStateOf(records: StepRecord[]) {
  return derive(
    [{ ...task("a"), flow: "implement-qa-review" }],
    records,
    qaFlow,
  ).tasks.a!;
}

describe("the verdict-correction tree exemption is scoped to the correction round", () => {
  it("a later round's authoring turn landing on the judged tree raises no-progress", () => {
    const state = stateOf([
      implement(1, "tree-1", 1),
      greenChecks(2, "tree-1"),
      reviewApprove(3, "tree-2", 1),
      { ...settlerVerdict(4, "changes"), tree: "tree-2", commit: "c4" },
      implement(5, "tree-1", 2),
      greenChecks(6, "tree-1"),
      reviewChanges(7, "tree-1", 2),
      implement(8, "tree-2", 3),
      greenChecks(9, "tree-2"),
      reviewChanges(10, "tree-2", 3),
      implement(11, "tree-1", 4),
    ]);
    expect(state.phase).toBe("stopped-task-settler");
    expect(state.park).toBeUndefined();
    expect(state.pendingSignal).toEqual({
      kind: "no-progress",
      evidence: expect.stringContaining("implement r4 repeats r1"),
    });
  });

  it("the correction round's own repeat stays exempt through QA", () => {
    const correction = [
      implement(1, "tree-1", 1),
      greenChecks(2, "tree-1"),
      { ...qaRecord(3, "accept", 1), tree: "tree-1", commit: "c3" },
      reviewApprove(4, "tree-2", 1),
      { ...settlerVerdict(5, "changes"), tree: "tree-2", commit: "c5" },
    ];
    const corrected = qaStateOf([
      ...correction,
      implement(6, "tree-1", 2),
      greenChecks(7, "tree-1"),
      { ...qaRecord(8, "accept", 2), tree: "tree-1", commit: "c8" },
    ]);
    expect(corrected.phase).toBe("review");
    expect(corrected.pendingSignal).toBeUndefined();

    const state = qaStateOf([
      ...correction,
      implement(6, "tree-1", 2),
      greenChecks(7, "tree-1"),
      { ...qaRecord(8, "accept", 2), tree: "tree-1", commit: "c8" },
      reviewApprove(9, "tree-1", 2),
    ]);
    expect(state.phase).toBe("merge");
    expect(state.pendingSignal).toBeUndefined();
    expect(state.park).toBeUndefined();
  });

  it("a subsequent verdict delta clears the old exemption and needs its own correction", () => {
    const blocked = stateOf([
      implement(1, "tree-1", 1),
      greenChecks(2, "tree-1"),
      reviewApprove(3, "tree-2", 1),
      { ...settlerVerdict(4, "changes"), tree: "tree-2", commit: "c4" },
      implement(5, "tree-1", 2),
      greenChecks(6, "tree-1"),
      reviewChanges(7, "tree-1", 2),
      implement(8, "tree-3", 3),
      greenChecks(9, "tree-3"),
      reviewApprove(10, "tree-4", 3),
    ]);
    expect(blocked.phase).toBe("stopped-task-settler");
    expect(blocked.pendingSignal?.kind).toBe("verdict-edit");
    expect(blocked.pendingSignal?.evidence).toContain("tree-3 -> tree-4");
    expect(blocked.status).not.toBe("merged");

    const restored = stateOf([
      implement(1, "tree-1", 1),
      greenChecks(2, "tree-1"),
      reviewApprove(3, "tree-2", 1),
      { ...settlerVerdict(4, "changes"), tree: "tree-2", commit: "c4" },
      implement(5, "tree-1", 2),
      greenChecks(6, "tree-1"),
      reviewChanges(7, "tree-1", 2),
      implement(8, "tree-3", 3),
      greenChecks(9, "tree-3"),
      reviewApprove(10, "tree-4", 3),
      { ...settlerVerdict(11, "changes", 3), tree: "tree-4", commit: "c11" },
      implement(12, "tree-3", 4),
      greenChecks(13, "tree-3"),
      reviewApprove(14, "tree-3", 4),
    ]);
    expect(restored.phase).toBe("merge");
    expect(restored.pendingSignal).toBeUndefined();
    expect(restored.park).toBeUndefined();
  });

  it("an in-round A->B->A loop at the judged tree still raises no-progress", () => {
    const state = stateOf([
      implement(1, "tree-1", 1),
      greenChecks(2, "tree-1"),
      reviewApprove(3, "tree-2", 1),
      { ...settlerVerdict(4, "changes"), tree: "tree-2", commit: "c4" },
      implement(5, "tree-1", 2),
      checksRed(6),
      implement(7, "tree-2", 2),
      checksRed(8),
      implement(9, "tree-1", 2),
    ]);
    expect(state.phase).toBe("stopped-task-settler");
    expect(state.park).toBeUndefined();
    expect(state.pendingSignal).toEqual({
      kind: "no-progress",
      evidence: expect.stringContaining("implement r2 repeats r1"),
    });
  });
});
