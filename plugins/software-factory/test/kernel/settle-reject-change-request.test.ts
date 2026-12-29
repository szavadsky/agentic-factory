import { describe, expect, it } from "bun:test";
import { handleStepResult } from "../../src/kernel/flow-result.js";
import type {
  ArtifactStore,
  FlowDefinition,
  FlowStep,
  KernelRuntime,
  RecordEnd,
  RecordStart,
  StepRecord,
  TaskFile,
  TaskState,
} from "../../src/kernel/types.js";
import { doneCheck, implement, review } from "./derive-builders.js";
import { rec, task } from "./helpers.js";

const implementStep: FlowStep = {
  id: "implement",
  prompt: "implementer",
  alias: "implementer",
};

const reviewStep = (patch: Partial<FlowStep> = {}): FlowStep => ({
  id: "review",
  prompt: "reviewer",
  alias: "reviewer",
  review: true,
  changeRequests: 2,
  ...patch,
});

const adjudicateStep = (patch: Partial<FlowStep> = {}): FlowStep => ({
  id: "adjudicate",
  prompt: "adjudicator",
  alias: "reviewer",
  adjudicate: "all",
  ...patch,
});

const activeState = (): TaskState => ({
  status: "running",
  turns: 0,
  round: 1,
  launches: {},
  kind: "development",
  flow: "implement-review",
  phase: "review",
});

interface SettleCapture {
  runtime: KernelRuntime;
  appended: { meta: RecordStart; end: RecordEnd }[];
}

function settleCapture(): SettleCapture {
  const appended: { meta: RecordStart; end: RecordEnd }[] = [];
  const store = {
    appendRecord: async (meta: RecordStart, end: RecordEnd) => {
      appended.push({ meta, end });
      return rec(100 + appended.length, { step: "park" });
    },
  } as unknown as ArtifactStore;
  return { runtime: { store } as unknown as KernelRuntime, appended };
}

async function settleReject(
  capture: SettleCapture,
  opts: {
    task: TaskFile;
    flow: FlowDefinition;
    step: FlowStep;
    prior: readonly StepRecord[];
    record: StepRecord;
  },
): Promise<void> {
  await handleStepResult(
    capture.runtime,
    opts.task,
    opts.step,
    activeState(),
    opts.flow,
    1,
    "/tmp/settle-reject-change-request",
    new Set(),
    opts.prior,
    opts.record,
    undefined,
    opts.record.outcome,
  );
}

const parks = (capture: SettleCapture): RecordEnd[] =>
  capture.appended
    .filter(({ meta }) => meta.step === "park")
    .map(({ end }) => end);

const adjudicateReject = (seq: number, round = 1): StepRecord =>
  rec(seq, {
    step: "adjudicate",
    round,
    outcome: {
      ending: { ending: "integrate" },
      summary: `adjudicate r${round}`,
      concerns: [],
      forward: [],
      verdict: "reject",
    },
  });

const reviewFlow = (step: FlowStep): FlowDefinition => ({
  steps: [implementStep, step],
});

describe("settle parks rejects only on the last call", () => {
  it("writes no park for a round-1 review reject", async () => {
    const capture = settleCapture();
    const step = reviewStep();
    await settleReject(capture, {
      task: task("a"),
      flow: reviewFlow(step),
      step,
      prior: [implement(1), doneCheck(2)],
      record: review(3, "reject"),
    });
    expect(parks(capture)).toEqual([]);
  });

  it("parks change-requests-exhausted for a last-call reject", async () => {
    const capture = settleCapture();
    const step = reviewStep();
    await settleReject(capture, {
      task: task("a"),
      flow: reviewFlow(step),
      step,
      prior: [
        implement(1),
        doneCheck(2),
        review(3, "reject"),
        implement(4, 2),
        doneCheck(5),
        review(6, "reject", 2),
        implement(7, 3),
        doneCheck(8),
      ],
      record: review(9, "reject", 3),
    });
    expect(parks(capture)).toHaveLength(1);
    expect(parks(capture)[0]!.cause?.kind).toBe("change-requests-exhausted");
  });

  it("parks a bound-zero review on its first reject", async () => {
    const capture = settleCapture();
    const step = reviewStep({ changeRequests: 0 });
    await settleReject(capture, {
      task: task("a"),
      flow: reviewFlow(step),
      step,
      prior: [implement(1), doneCheck(2)],
      record: review(3, "reject"),
    });
    expect(parks(capture)).toHaveLength(1);
    expect(parks(capture)[0]!.cause?.kind).toBe("change-requests-exhausted");
  });

  it("writes no park for a first adjudicate reject", async () => {
    const capture = settleCapture();
    const step = adjudicateStep();
    await settleReject(capture, {
      task: task("a"),
      flow: { steps: [implementStep, reviewStep(), step] },
      step,
      prior: [implement(1), doneCheck(2), review(3, "changes")],
      record: adjudicateReject(4),
    });
    expect(parks(capture)).toEqual([]);
  });

  it("parks change-requests-exhausted once adjudicate rejects reach the bound", async () => {
    const capture = settleCapture();
    const step = adjudicateStep();
    await settleReject(capture, {
      task: task("a"),
      flow: { steps: [implementStep, reviewStep({ changeRequests: 5 }), step] },
      step,
      prior: [
        implement(1),
        doneCheck(2),
        review(3, "changes"),
        adjudicateReject(4),
        implement(5, 2),
        doneCheck(6),
        review(7, "changes", 2),
        adjudicateReject(8, 2),
        implement(9, 3),
        doneCheck(10),
        review(11, "changes", 3),
      ],
      record: adjudicateReject(12, 3),
    });
    expect(parks(capture)).toHaveLength(1);
    expect(parks(capture)[0]!.cause?.kind).toBe("change-requests-exhausted");
  });

  it("writes no park for a validate review reject (adjudicator owns it)", async () => {
    const capture = settleCapture();
    const step = reviewStep();
    const flow: FlowDefinition = {
      steps: [
        implementStep,
        step,
        { id: "review2", prompt: "reviewer", alias: "reviewer", review: true },
        adjudicateStep({ iterateAuthor: true }),
      ],
    };
    await settleReject(capture, {
      task: task("a"),
      flow,
      step,
      prior: [implement(1)],
      record: review(2, "reject"),
    });
    expect(parks(capture)).toEqual([]);
  });
});
