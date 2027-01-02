/**
 * The five mechanical park signals GAPS listed: a second crash, a second
 * conflict, a repeated tree, a last-call `changes` and a persistent overflow.
 * Each raises a signal the settler turn reads; its structured output retries,
 * fixes or parks, and the kernel never parks on the signal itself.
 */
import { describe, expect, it } from "bun:test";
import { derive } from "../../src/kernel/derive.js";
import { reduceTask } from "../../src/kernel/derive/task-reduce.js";
import { next } from "../../src/kernel/next.js";
import { STOPPED_TASK_SETTLER_STEP } from "../../src/kernel/pending-signal.js";
import type {
  FlowDefinition,
  Limits,
  StepRecord,
} from "../../src/kernel/types.js";
import { implement, review } from "./derive-builders.js";
import { cause, rec, script, task } from "./helpers.js";

const IMPLEMENT = {
  id: "implement",
  prompt: "implementer",
  alias: "implementer",
} as const;

const REVIEW = {
  id: "review",
  prompt: "reviewer",
  alias: "reviewer",
  review: true,
  changeRequests: 3,
} as const;

const checks = (seq: number): StepRecord =>
  script(seq, {
    step: "checks",
    ok: true,
    checks: [],
    startedAt: new Date(seq).toISOString(),
  });

const mergeConflict = (seq: number): StepRecord =>
  script(seq, {
    step: "merge",
    ok: false,
    cause: cause("conflict: task.txt"),
    startedAt: new Date(seq).toISOString(),
  });

const mergeFailed = (seq: number): StepRecord =>
  script(seq, {
    step: "merge",
    ok: false,
    cause: cause("merge-failed: landing refused"),
    startedAt: new Date(seq).toISOString(),
  });

const resolve = (seq: number): StepRecord =>
  rec(seq, {
    step: "resolve",
    startedAt: new Date(seq).toISOString(),
    outcome: {
      status: "done",
      summary: "resolved the conflict",
      concerns: [],
      forward: [],
    },
  });

const crash = (seq: number): StepRecord =>
  rec(seq, {
    step: "implement",
    startedAt: new Date(seq).toISOString(),
    stop: { kind: "infra", cause: "crash", details: "runner lost" },
  });

const overflow = (seq: number): StepRecord =>
  rec(seq, {
    step: "implement",
    startedAt: new Date(seq).toISOString(),
    stop: { kind: "infra", cause: "overflow", details: "context window" },
  });

const settlerRecord = (
  seq: number,
  verdict: "approve" | "changes" | "reject",
  round = 1,
): StepRecord =>
  rec(seq, {
    step: STOPPED_TASK_SETTLER_STEP,
    round,
    startedAt: new Date(seq).toISOString(),
    outcome: {
      ending: { ending: "integrate" },
      summary: `decided ${verdict}`,
      concerns: [],
      forward: [],
      verdict,
    },
  });

function limitsFor(flow: FlowDefinition): Limits {
  return {
    flows: { "implement-review": flow },
    iterations: 1,
    planCheckRounds: 2,
  };
}

function nextActions(state: ReturnType<typeof derive>, flow: FlowDefinition) {
  return next(state, limitsFor(flow), new Set());
}

const FLOW: FlowDefinition = { steps: [IMPLEMENT, REVIEW] };
const CONFLICT_FLOW: FlowDefinition = {
  steps: [IMPLEMENT, { ...REVIEW, changeRequests: 1 }],
  on: { conflict: { id: "resolve", prompt: "steward", alias: "steward" } },
};

describe("kernel parks route to an agent", () => {
  it("raises the repeated-tree signal and the settler's changes opens a fix round", () => {
    const records = [
      implement(1, 1, { tree: "tree-A", commit: "cA", base: "c0" }),
      checks(2),
      review(3, "changes", 1),
      implement(4, 2, { tree: "tree-B", commit: "cB", base: "c0" }),
      checks(5),
      review(6, "changes", 2),
      implement(7, 3, { tree: "tree-A", commit: "cA2", base: "c0" }),
    ];
    const signalled = reduceTask(task("a"), records, FLOW);
    expect(signalled.phase).toBe(STOPPED_TASK_SETTLER_STEP);
    expect(signalled.park).toBeUndefined();
    expect(signalled.pendingSignal).toEqual({
      kind: "no-progress",
      evidence: expect.stringContaining("implement r3 repeats r1"),
    });

    const derived = derive([task("a")], records, {
      "implement-review": FLOW,
    });
    expect(nextActions(derived, FLOW)).toEqual([
      { kind: "step", slug: "a", step: STOPPED_TASK_SETTLER_STEP, round: 3 },
    ]);

    const fixed = reduceTask(
      task("a"),
      [...records, settlerRecord(8, "changes", 3)],
      FLOW,
    );
    expect(fixed.pendingSignal).toBeUndefined();
    expect(fixed.park).toBeUndefined();
    expect(fixed.phase).toBe("implement");
    expect(fixed.round).toBe(4);
  });

  it("raises the second-crash signal and the settler's approve retries the step", () => {
    const records = [crash(1), crash(2)];
    const signalled = reduceTask(task("a"), records, FLOW);
    expect(signalled.phase).toBe(STOPPED_TASK_SETTLER_STEP);
    expect(signalled.park).toBeUndefined();
    expect(signalled.pendingSignal).toEqual({
      kind: "infra",
      evidence: "implement reported crash: runner lost twice",
    });

    const retried = reduceTask(
      task("a"),
      [...records, settlerRecord(3, "approve")],
      FLOW,
    );
    expect(retried.pendingSignal).toBeUndefined();
    expect(retried.park).toBeUndefined();
    expect(retried.phase).toBe("implement");
  });

  it("raises the second-conflict signal and the settler's approve retries the landing", () => {
    const records = [
      implement(1, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
      checks(2),
      review(3, "approve"),
      mergeConflict(4),
      resolve(5),
      checks(6),
      mergeConflict(7),
    ];
    const flow = CONFLICT_FLOW;
    const signalled = reduceTask(task("a"), records, flow);
    expect(signalled.phase).toBe(STOPPED_TASK_SETTLER_STEP);
    expect(signalled.park).toBeUndefined();
    expect(signalled.pendingSignal).toEqual({
      kind: "conflict",
      evidence: "the merge conflicted again after its resolve turn: task.txt",
    });

    const derived = derive([task("a")], records, {
      "implement-review": flow,
    });
    expect(nextActions(derived, flow)).toEqual([
      { kind: "step", slug: "a", step: STOPPED_TASK_SETTLER_STEP, round: 1 },
    ]);

    const retried = reduceTask(
      task("a"),
      [...records, settlerRecord(8, "approve")],
      flow,
    );
    expect(retried.pendingSignal).toBeUndefined();
    expect(retried.park).toBeUndefined();
    expect(retried.phase).toBe("merge");
  });

  it("raises the last-call changes signal and the settler's reject parks its kind", () => {
    const flow: FlowDefinition = {
      steps: [IMPLEMENT, { ...REVIEW, changeRequests: 1 }],
    };
    const records = [
      implement(1, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
      checks(2),
      review(3, "changes", 1),
      implement(4, 2, { tree: "tree-2", commit: "c2", base: "c0" }),
      checks(5),
      review(6, "changes", 2),
    ];
    const signalled = reduceTask(task("a"), records, flow);
    expect(signalled.phase).toBe(STOPPED_TASK_SETTLER_STEP);
    expect(signalled.park).toBeUndefined();
    expect(signalled.pendingSignal).toEqual({
      kind: "invalid-outcome",
      evidence: "changes on the last review call: review r2",
    });

    const derived = derive([task("a")], records, {
      "implement-review": flow,
    });
    expect(nextActions(derived, flow)).toEqual([
      { kind: "step", slug: "a", step: STOPPED_TASK_SETTLER_STEP, round: 2 },
    ]);

    const parked = reduceTask(
      task("a"),
      [...records, settlerRecord(7, "reject", 2)],
      flow,
    );
    expect(parked.pendingSignal).toBeUndefined();
    expect(parked.phase).toBe("parked");
    expect(parked.park).toEqual({
      kind: "invalid-outcome",
      detail: expect.stringContaining("the settler rejected: decided reject"),
    });
  });

  it("raises the persistent-overflow signal and the settler's changes opens a fix round", () => {
    const records = [overflow(1)];
    const signalled = reduceTask(task("a"), records, FLOW);
    expect(signalled.phase).toBe(STOPPED_TASK_SETTLER_STEP);
    expect(signalled.park).toBeUndefined();
    expect(signalled.pendingSignal).toEqual({
      kind: "overflow",
      evidence: "overflow in implement: context window",
    });

    const fixed = reduceTask(
      task("a"),
      [...records, settlerRecord(2, "changes")],
      FLOW,
    );
    expect(fixed.pendingSignal).toBeUndefined();
    expect(fixed.park).toBeUndefined();
    expect(fixed.phase).toBe("implement");
    expect(fixed.round).toBe(2);

    const parked = reduceTask(
      task("a"),
      [...records, settlerRecord(2, "reject")],
      FLOW,
    );
    expect(parked.pendingSignal).toBeUndefined();
    expect(parked.phase).toBe("parked");
    expect(parked.park).toEqual({
      kind: "overflow",
      detail: expect.stringContaining("the settler rejected: decided reject"),
    });
  });

  it("raises the conflict signal when a merge conflicts and the flow has no resolve step", () => {
    const records = [
      implement(1, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
      checks(2),
      review(3, "approve"),
      mergeConflict(4),
    ];
    const signalled = reduceTask(task("a"), records, FLOW);
    expect(signalled.phase).toBe(STOPPED_TASK_SETTLER_STEP);
    expect(signalled.park).toBeUndefined();
    expect(signalled.pendingSignal).toEqual({
      kind: "conflict",
      evidence:
        "the merge conflicted and the flow has no resolve step: task.txt",
    });

    const retried = reduceTask(
      task("a"),
      [...records, settlerRecord(5, "approve")],
      FLOW,
    );
    expect(retried.pendingSignal).toBeUndefined();
    expect(retried.park).toBeUndefined();
    expect(retried.phase).toBe("merge");
  });

  it("raises the merge-failed signal and the settler's reject parks citing its verdict", () => {
    const records = [
      implement(1, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
      checks(2),
      review(3, "approve"),
      mergeFailed(4),
    ];
    const signalled = reduceTask(task("a"), records, FLOW);
    expect(signalled.phase).toBe(STOPPED_TASK_SETTLER_STEP);
    expect(signalled.park).toBeUndefined();
    expect(signalled.pendingSignal).toEqual({
      kind: "merge-failed",
      evidence: "merge-failed: landing refused",
    });

    const retried = reduceTask(
      task("a"),
      [...records, settlerRecord(5, "approve")],
      FLOW,
    );
    expect(retried.pendingSignal).toBeUndefined();
    expect(retried.park).toBeUndefined();
    expect(retried.phase).toBe("merge");

    const parked = reduceTask(
      task("a"),
      [...records, settlerRecord(5, "reject")],
      FLOW,
    );
    expect(parked.pendingSignal).toBeUndefined();
    expect(parked.phase).toBe("parked");
    expect(parked.park).toEqual({
      kind: "merge-failed",
      detail: expect.stringContaining("the settler rejected: decided reject"),
    });
    expect(parked.parkEvidence).toEqual({
      step: STOPPED_TASK_SETTLER_STEP,
      seq: 5,
      verdict: "reject",
      commit: "c1",
    });
  });

  it("raises the invalid-outcome signal when QA delivers no verdict", () => {
    const flow: FlowDefinition = {
      steps: [
        IMPLEMENT,
        { id: "qa", prompt: "qa", alias: "qa", qa: true, changeRequests: 2 },
        REVIEW,
      ],
    };
    const records = [
      implement(1, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
      rec(2, {
        step: "qa",
        startedAt: new Date(2).toISOString(),
        outcome: {
          ending: { ending: "integrate" },
          summary: "qa silent",
          concerns: [],
          forward: [],
        },
      }),
    ];
    const signalled = reduceTask(task("a"), records, flow);
    expect(signalled.phase).toBe(STOPPED_TASK_SETTLER_STEP);
    expect(signalled.park).toBeUndefined();
    expect(signalled.pendingSignal).toEqual({
      kind: "invalid-outcome",
      evidence: "qa turn delivered no qa verdict: qa silent",
    });
  });
});
