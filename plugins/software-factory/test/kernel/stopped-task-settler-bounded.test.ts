import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { callLimitForBound } from "../../src/kernel/change-request-default.js";
import { reduceTask } from "../../src/kernel/derive/task-reduce.js";
import {
  isLastStoppedTaskSettlerCall,
  STOPPED_TASK_SETTLER_STEP,
  stoppedTaskSettlerCallLimit,
} from "../../src/kernel/pending-signal.js";
import {
  checksFixLimit,
  isLastChecksFixCall,
  isLastReviewCall,
  reviewRoundLimit,
} from "../../src/kernel/review.js";
import type {
  FlowDefinition,
  FlowStep,
  StepRecord,
} from "../../src/kernel/types.js";
import { redMergeGate } from "./derive-builders.js";
import { causeText, rec, script, task } from "./helpers.js";
import { scriptStallLeave, whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

const IMPLEMENT: FlowStep = {
  id: "implement",
  prompt: "implementer",
  schema: "implement",
  alias: "implementer",
};

function decideFlow(changeRequests: number): FlowDefinition {
  return {
    steps: [IMPLEMENT],
    on: {
      red: { ...IMPLEMENT, changes: { max: 0 } },
      stuck: {
        id: "stopped-task-settler",
        prompt: "stopped-task-settler",
        alias: "reviewer",
        review: true,
        deliverable: "verdict",
        changes: { max: changeRequests },
      },
    },
  };
}

const implement = (seq: number, round = 1): StepRecord =>
  rec(seq, {
    step: "implement",
    round,
    tree: `tree-${seq}`,
    commit: `c${seq}`,
    base: "c0",
    startedAt: new Date(seq).toISOString(),
    outcome: {
      ending: { ending: "integrate" },
      summary: `implemented r${round}`,
      concerns: [],
      forward: [],
    },
  });

const failedChecks = (seq: number): StepRecord =>
  script(seq, {
    step: "checks",
    ok: false,
    checks: [
      {
        name: "unit",
        ok: false,
        summary: "exit 1",
        output: "",
        fingerprint: "unit",
      },
    ],
    startedAt: new Date(seq).toISOString(),
  });

const settlerRecord = (
  seq: number,
  verdict: "approve" | "changes" | "reject",
  concerns: NonNullable<StepRecord["outcome"]>["concerns"] = [],
): StepRecord =>
  rec(seq, {
    step: STOPPED_TASK_SETTLER_STEP,
    startedAt: new Date(seq).toISOString(),
    outcome: {
      ending: { ending: "integrate" },
      summary: `decided ${verdict}`,
      concerns,
      forward: [],
      verdict,
    },
  });

/**
 * Fix→red→decide with a checks step that allows one fix: the first red earns
 * that fix, the second raises the gate signal.
 */
const firstRedLoop = (): StepRecord[] => [
  implement(1),
  failedChecks(2),
  implement(3, 2),
  failedChecks(4),
];

/** The second loop after the settler's first `changes` reset the fix budget. */
const secondRedLoop = (): StepRecord[] => [
  ...firstRedLoop(),
  settlerRecord(5, "changes"),
  implement(6, 2),
  failedChecks(7),
  implement(8, 3),
  failedChecks(9),
];

describe("settler bound", () => {
  it("counts every settler call and trips at the configured bound", () => {
    const flow = decideFlow(1);
    const first = reduceTask(task("a"), firstRedLoop(), flow);
    expect(first.phase).toBe(STOPPED_TASK_SETTLER_STEP);
    expect(first.settlerCalls).toBe(0);
    expect(isLastStoppedTaskSettlerCall(flow, first.settlerCalls)).toBe(false);

    const granted = reduceTask(
      task("a"),
      [...firstRedLoop(), settlerRecord(5, "changes")],
      flow,
    );
    expect(granted.phase).toBe("implement");
    expect(granted.settlerCalls).toBe(1);
    expect(granted.gateFix).toBe(true);

    const second = reduceTask(task("a"), secondRedLoop(), flow);
    expect(second.phase).toBe(STOPPED_TASK_SETTLER_STEP);
    expect(second.settlerCalls).toBe(1);
    expect(isLastStoppedTaskSettlerCall(flow, second.settlerCalls)).toBe(true);
  });

  it("holds a changes verdict on the last call instead of granting a fix", () => {
    const flow = decideFlow(1);
    const reduction = reduceTask(
      task("a"),
      [...secondRedLoop(), settlerRecord(10, "changes")],
      flow,
    );
    expect(reduction.phase).toBe("held");
    expect(reduction.pendingSignal).toBeUndefined();
    expect(reduction.park).toBeUndefined();
    expect(reduction.hold).toContain("changes on the last settler call");
    expect(reduction.gateFix).toBeUndefined();
  });

  it("honors no change request when the flow configures a zero bound", () => {
    const flow = decideFlow(0);
    expect(isLastStoppedTaskSettlerCall(flow, 0)).toBe(true);
    const reduction = reduceTask(
      task("a"),
      [...firstRedLoop(), settlerRecord(5, "changes")],
      flow,
    );
    expect(reduction.phase).toBe("held");
    expect(reduction.park).toBeUndefined();
    expect(reduction.hold).toContain("changes on the last settler call");
  });

  it("keeps a red gate owed on the last settler approval and holds at the spent bound", () => {
    const flow = decideFlow(1);
    const shipped = reduceTask(
      task("a"),
      [...secondRedLoop(), settlerRecord(10, "approve")],
      flow,
    );
    expect(shipped.park).toBeUndefined();
    expect(shipped.phase).toBe("implement");
    expect(shipped.gateFix).toBe(true);

    const afterRed = reduceTask(
      task("a"),
      [...secondRedLoop(), settlerRecord(10, "approve"), redMergeGate(11)],
      flow,
    );
    expect(afterRed.phase).toBe("held");
    expect(afterRed.pendingSignal).toBeUndefined();
    expect(afterRed.park).toBeUndefined();
    expect(afterRed.hold).toContain("merge gates red after the gate fix: unit");
    expect(afterRed.hold).toContain("the settler spent its 2 calls");
  });

  it("serves the settler turn on the review step's resolved role", async () => {
    await runDispatchScenario({
      repo: {
        gates: [{ id: "unit", command: "exit 1" }],
        aliases: {
          architect: { harness: "fake", model: "fake-architect" },
          pm: { harness: "fake", model: "fake-pm" },
          digest: { harness: "fake", model: "fake-digest" },
          implementer: {
            harness: "fake",
            model: "fake-impl",
            fallbacks: [{ model: "fake-impl-b" }],
          },
          "implementer-b": { harness: "fake", model: "fake-impl-b" },
          researcher: { harness: "fake", model: "fake-research" },
          reviewer: { harness: "fake", model: "fake-review" },
          codereviewer: { harness: "fake", model: "fake-code" },
          qa: { harness: "fake", model: "fake-qa" },
          steward: { harness: "fake", model: "fake-steward" },
          "tech-lead": { harness: "fake", model: "fake-check" },
          intent: { harness: "fake", model: "fake-intent" },
          "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
          "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
        },
        process: {
          flows: {
            "implement-review": {
              steps: [
                {
                  id: "implement",
                  prompt: "implementer",
                  schema: "implement",
                  alias: "implementer",
                },
                { id: "checks", changeRequests: 0 },
                {
                  id: "review",
                  prompt: "reviewer",
                  role: "codereviewer",
                  alias: "reviewer",
                  review: true,
                },
              ],
              "stopped-task-settler": { changeRequests: 1 },
            },
          },
        },
      },
      tasks: [task("task")],
      script: (harness, ctx) => {
        let implemented = 0;
        harness.script(
          (req, ctx) => {
            implemented += 1;
            fs.writeFileSync(
              path.join(req.cwd!, `file-${implemented}.txt`),
              `v${implemented}\n`,
              "utf8",
            );
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: `implemented v${implemented}`,
                changeSummary: `implemented v${implemented}`,
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "implement" }), fallback: true },
        );
        let decideRound = 0;
        harness.script(
          (req, ctx) => {
            decideRound += 1;
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary:
                  decideRound === 2 ? "ship the red gate" : "1. make it green",
                verdict: decideRound === 2 ? "approve" : "changes",
              }),
            );
            return fakeTurnResult(req);
          },
          {
            when: whenTurn({ step: STOPPED_TASK_SETTLER_STEP }),
            fallback: true,
          },
        );
        scriptStallLeave(harness, ["task"], undefined, () => ctx.runtime);
      },
      assert: ({ records, harness }) => {
        const settlerCalls = harness.calls.filter(
          (call) =>
            fakeTurnIdentity(call, STOPPED_TASK_SETTLER_STEP).step ===
            STOPPED_TASK_SETTLER_STEP,
        );
        expect(settlerCalls).toHaveLength(2);
        for (const call of settlerCalls) {
          expect(call.model.id).toBe("fake-code");
        }
        const decides = records.filter(
          (record) =>
            record.slug === "task" && record.step === STOPPED_TASK_SETTLER_STEP,
        );
        expect(decides.map((record) => record.alias)).toEqual([
          "codereviewer",
          "codereviewer",
        ]);
      },
    });
  });

  it("renders the last call and records its concerns when dispatch reaches the bound", async () => {
    const debtText = "the unit gate stays red on this branch";
    await runDispatchScenario({
      repo: {
        gates: [{ id: "unit", command: "exit 1" }],
        process: {
          flows: {
            "implement-review": {
              steps: [
                {
                  id: "implement",
                  prompt: "implementer",
                  schema: "implement",
                  alias: "implementer",
                },
                { id: "checks", changeRequests: 0 },
                { id: "resolve", prompt: "steward", alias: "steward" },
              ],
              "stopped-task-settler": { changeRequests: 1 },
            },
          },
        },
      },
      tasks: [task("task")],
      script: (harness, ctx) => {
        let implemented = 0;
        harness.script(
          (req, ctx) => {
            implemented += 1;
            fs.writeFileSync(
              path.join(req.cwd!, `file-${implemented}.txt`),
              `v${implemented}\n`,
              "utf8",
            );
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: `implemented v${implemented}`,
                changeSummary: `implemented v${implemented}`,
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "implement" }), fallback: true },
        );
        let decideRound = 0;
        harness.script(
          (req, ctx) => {
            decideRound += 1;
            // The bound allows two calls: the second is the last call.
            if (decideRound === 2) {
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "ship the red gate as accepted debt",
                  verdict: "approve",
                  concerns: [{ kind: "risk", text: debtText }],
                }),
              );
            } else {
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "1. make the gate green",
                  verdict: "changes",
                }),
              );
            }
            return fakeTurnResult(req);
          },
          {
            when: whenTurn({ step: STOPPED_TASK_SETTLER_STEP }),
            fallback: true,
          },
        );
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(outcome({ summary: "steward found no repair" }));
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "steward" }), fallback: true },
        );
        scriptStallLeave(harness, ["task"], undefined, () => ctx.runtime);
      },
      assert: ({ records, state, harness }) => {
        const settlerCalls = harness.calls.filter(
          (call) =>
            fakeTurnIdentity(call, STOPPED_TASK_SETTLER_STEP).step ===
            STOPPED_TASK_SETTLER_STEP,
        );
        expect(settlerCalls).toHaveLength(2);

        expect(state.tasks.task!.status).toBe("pending");
        expect(state.tasks.task!.phase).toBe("held");
        expect(state.tasks.task!.cause?.kind).toBe("held");
        expect(causeText(state.tasks.task!.cause)).toContain(
          "the settler spent its 2 calls",
        );

        const decides = records.filter(
          (record) =>
            record.slug === "task" && record.step === STOPPED_TASK_SETTLER_STEP,
        );
        expect(decides).toHaveLength(2);
        expect(decides[1]!.outcome?.verdict).toBe("approve");
        expect(
          (decides[1]!.outcome?.concerns ?? []).some(
            (concern) => concern.text === debtText,
          ),
        ).toBe(true);
        const debt = records.find(
          (record) =>
            record.slug === "task" &&
            record.step === "debt" &&
            (record.outcome?.concerns ?? []).some(
              (concern) => concern.text === debtText,
            ),
        );
        expect(debt).toBeDefined();
      },
    });
  });
});

describe("change-request bound limits", () => {
  it("puts the shared limit one past the configured bound", () => {
    expect(callLimitForBound(0)).toBe(1);
    expect(callLimitForBound(2)).toBe(3);
  });

  it("bounds review rounds", () => {
    const review: FlowStep = { id: "review", changeRequests: 2 };
    expect(reviewRoundLimit(review)).toBe(3);
    expect(isLastReviewCall(review, 1)).toBe(false);
    expect(isLastReviewCall(review, 2)).toBe(true);
    expect(isLastReviewCall(review, 3)).toBe(true);
  });

  it("bounds checks fixes", () => {
    const flow: FlowDefinition = {
      steps: [IMPLEMENT],
      on: { red: { ...IMPLEMENT, changes: { max: 0 } } },
    };
    expect(checksFixLimit(flow)).toBe(1);
    expect(isLastChecksFixCall(flow, 0)).toBe(false);
    expect(isLastChecksFixCall(flow, 1)).toBe(true);
  });

  it("bounds settler calls", () => {
    const flow = decideFlow(2);
    expect(stoppedTaskSettlerCallLimit(flow)).toBe(3);
    expect(isLastStoppedTaskSettlerCall(flow, 1)).toBe(false);
    expect(isLastStoppedTaskSettlerCall(flow, 2)).toBe(true);
  });
});
