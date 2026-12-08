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
import { review } from "./derive-builders.js";
import { rec, task } from "./helpers.js";

const reviewStep = (patch: Partial<FlowStep> = {}): FlowStep => ({
  id: "review",
  prompt: "reviewer",
  alias: "reviewer",
  review: true,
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
    step: FlowStep;
    state: TaskState;
    prior: readonly StepRecord[];
    record: StepRecord;
  },
): Promise<void> {
  const flow: FlowDefinition = { steps: [opts.step] };
  await handleStepResult(
    capture.runtime,
    opts.task,
    opts.step,
    opts.state,
    flow,
    1,
    "/tmp/settle-reject-strikes",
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

const adjudicateReject = (
  seq: number,
  round = 1,
  patch: Partial<StepRecord> = {},
): StepRecord =>
  rec(seq, {
    step: "adjudicate",
    round,
    outcome: {
      status: "done",
      summary: `adjudicate r${round}`,
      concerns: [],
      forward: [],
      verdict: "reject",
    },
    ...patch,
  });

describe("settle parks rejects only at the strike bound", () => {
  it("writes no park for a first review reject under the default bound", async () => {
    const capture = settleCapture();
    await settleReject(capture, {
      task: task("a"),
      step: reviewStep(),
      state: activeState(),
      prior: [],
      record: review(1, "reject"),
    });
    expect(parks(capture)).toEqual([]);
  });

  it("parks review-rejected once the default bound's second strike lands", async () => {
    const capture = settleCapture();
    await settleReject(capture, {
      task: task("a"),
      step: reviewStep(),
      state: activeState(),
      prior: [review(1, "reject")],
      record: review(2, "reject", 2),
    });
    expect(parks(capture)).toHaveLength(1);
    expect(parks(capture)[0]!.cause?.kind).toBe("review-rejected");
  });

  it("parks a single-strike review on its first reject, as before", async () => {
    const capture = settleCapture();
    await settleReject(capture, {
      task: task("a"),
      step: reviewStep({ rejectStrikes: 1 }),
      state: activeState(),
      prior: [],
      record: review(1, "reject"),
    });
    expect(parks(capture)).toHaveLength(1);
    expect(parks(capture)[0]!.cause?.kind).toBe("review-rejected");
  });

  it("spends no strike on an old-revision reject", async () => {
    const capture = settleCapture();
    await settleReject(capture, {
      task: task("a", { revision: 1 }),
      step: reviewStep(),
      state: activeState(),
      prior: [review(1, "reject")],
      record: { ...review(2, "reject"), revision: 1 },
    });
    expect(parks(capture)).toEqual([]);
  });

  it("writes no park for a first adjudicate reject under the default bound", async () => {
    const capture = settleCapture();
    await settleReject(capture, {
      task: task("a"),
      step: adjudicateStep(),
      state: activeState(),
      prior: [],
      record: adjudicateReject(3),
    });
    expect(parks(capture)).toEqual([]);
  });

  it("parks review-rejected once the adjudicator's strikes reach the bound", async () => {
    const capture = settleCapture();
    await settleReject(capture, {
      task: task("a"),
      step: adjudicateStep(),
      state: activeState(),
      prior: [adjudicateReject(3)],
      record: adjudicateReject(4, 2),
    });
    expect(parks(capture)).toHaveLength(1);
    expect(parks(capture)[0]!.cause?.kind).toBe("review-rejected");
  });
});
