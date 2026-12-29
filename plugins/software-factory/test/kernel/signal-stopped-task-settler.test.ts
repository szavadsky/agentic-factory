import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { forwardedConcerns } from "../../src/kernel/context-pack.js";
import { DEFAULT_FLOWS, reduceTask } from "../../src/kernel/derive-task.js";
import { STOPPED_TASK_SETTLER_STEP } from "../../src/kernel/pending-signal.js";
import type { StepRecord } from "../../src/kernel/types.js";
import {
  advance,
  failedChecks,
  implement,
  review,
  settlerVerdict,
} from "./derive-builders.js";
import { causeText, script, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  scriptStallJudgedNothing,
  scriptStallLeave,
  whenTurn,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

const WORKTREE_FILE = "task.txt";
const APPROVED_CONCERN = "the branch ships on the prior turn's evidence";

const checks = (seq: number, ok = true): StepRecord =>
  script(seq, {
    step: "checks",
    ok,
    checks: [],
    startedAt: new Date(seq).toISOString(),
  });

/** Writes the worktree file through the cwd the turn reports. */
function writeWorktreeFile(dir: string | undefined): void {
  fs.writeFileSync(path.join(dir!, WORKTREE_FILE), "done\n", "utf8");
}

function scriptImplementFirstWrites(harness: FakeHarness): void {
  let calls = 0;
  harness.script(
    (req, ctx) => {
      calls += 1;
      if (calls === 1) writeWorktreeFile(req.cwd);
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: calls === 1 ? "wrote the file" : "nothing to change",
          changeSummary: calls === 1 ? "write worktree file" : "no change",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "implement" }), fallback: true },
  );
}

function scriptImplementSecondWrites(harness: FakeHarness): void {
  let calls = 0;
  harness.script(
    (req, ctx) => {
      calls += 1;
      if (calls === 2) writeWorktreeFile(req.cwd);
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: calls === 1 ? "nothing to change" : "wrote the file",
          changeSummary: calls === 1 ? "no change" : "write worktree file",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "implement" }), fallback: true },
  );
}

function scriptImplementNothing(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "nothing to change",
          changeSummary: "no change",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "implement" }), fallback: true },
  );
}

function scriptReviewChangesThenApprove(harness: FakeHarness): void {
  let calls = 0;
  harness.script(
    (req, ctx) => {
      calls += 1;
      const summary = calls === 1 ? "1. confirm the fix" : "the work ships";
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary,
          verdict: calls === 1 ? "changes" : "approve",
          changeSummary: summary,
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "review" }), fallback: true },
  );
}

function scriptSettler(
  harness: FakeHarness,
  summary: string,
  verdict: "approve" | "changes" | "reject",
  concern?: string,
): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary,
          verdict,
          ...(concern === undefined
            ? {}
            : {
                concerns: [{ kind: "risk", text: concern }],
              }),
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: STOPPED_TASK_SETTLER_STEP }), fallback: true },
  );
}

function settlerCalls(harness: FakeHarness) {
  return harness.calls.filter(
    (call) => fakeTurnIdentity(call).step === STOPPED_TASK_SETTLER_STEP,
  );
}

const justImplementTask = () =>
  task("task", { flow: "just-implement", scope: [WORKTREE_FILE] });

function registerApproveShips(): void {
  it("follows an empty implement turn with a settler turn that approves and ships", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: [WORKTREE_FILE] })],
      script: (harness) => {
        scriptStallJudgedNothing(harness);
        scriptImplementFirstWrites(harness);
        scriptReviewChangesThenApprove(harness);
        scriptSettler(
          harness,
          "kept work is sufficient",
          "approve",
          APPROVED_CONCERN,
        );
      },
      assert: ({ dispatch, harness, records, state }) => {
        console.log(
          JSON.stringify(
            records.map((r) => ({
              step: r.step,
              alias: r.alias,
              cause: (r as unknown as { cause?: unknown }).cause,
              stop: (r as unknown as { stop?: unknown }).stop,
            })),
          ),
        );
        expect(dispatch.reason).toBe("boundary");
        expect(
          records.filter((record) => record.step === "implement"),
        ).toHaveLength(2);
        expect(settlerCalls(harness)).toHaveLength(1);
        // The settler borrows the reviewer's live session.
        expect(settlerCalls(harness)[0]!.session).toBeDefined();
        expect(state.tasks.task!.status).toBe("merged");
        // The settler's concern reaches the pack that reads these records.
        expect(
          forwardedConcerns(records).some(
            (concern) => concern.text === APPROVED_CONCERN,
          ),
        ).toBe(true);
      },
    });
  });
}

function registerChangesContinues(): void {
  it("opens the next fix round when the settler answers changes", async () => {
    await runDispatchScenario({
      tasks: [justImplementTask()],
      script: (fake) => {
        scriptImplementSecondWrites(fake);
        scriptSettler(
          fake,
          "1. write task.txt with the done-when evidence",
          "changes",
        );
      },
      assert: ({ harness, records, state }) => {
        const implemented = records.filter(
          (record) => record.step === "implement",
        );
        expect(implemented.map((record) => record.round)).toEqual([1, 2]);
        const second = harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === "implement",
        )[1]!;
        expect(promptWithFolder(second)).toContain(
          "write task.txt with the done-when evidence",
        );
        // No reviewer session exists on this flow: a fresh reviewer-alias turn.
        expect(settlerCalls(harness)[0]!.model.id).toBe("fake-review");
        expect(state.tasks.task!.status).toBe("merged");
      },
    });
  });
}

function registerRejectParks(): void {
  it("parks the signal for the PM when the settler rejects the work", async () => {
    await runDispatchScenario({
      tasks: [justImplementTask()],
      script: (fake) => {
        scriptImplementNothing(fake);
        scriptSettler(fake, "the branch contradicts the done-when", "reject");
        scriptStallLeave(fake, ["task"]);
      },
      assert: ({ state }) => {
        expect(state.tasks.task!.status).toBe("parked");
        expect(causeText(state.tasks.task!.cause)).toContain(
          "the branch contradicts the done-when",
        );
      },
    });
  });
}

function registerNoOutcomeStops(): void {
  it("parks after one reminder when the settler settles no outcome, never looping", async () => {
    await runDispatchScenario({
      tasks: [justImplementTask()],
      script: (fake) => {
        scriptImplementNothing(fake);
        // No outcome at all, on the turn and on its reminder.
        fake.script(
          (req) => fakeTurnResult(req, { text: "I looked and said nothing" }),
          {
            when: whenTurn({ step: STOPPED_TASK_SETTLER_STEP }),
            fallback: true,
          },
        );
        scriptStallLeave(fake, ["task"]);
      },
      assert: ({ harness, records, state }) => {
        const settlerRecords = records.filter(
          (record) =>
            record.step === STOPPED_TASK_SETTLER_STEP && record.endedAt,
        );
        expect(settlerRecords).toHaveLength(1);
        expect(settlerRecords[0]!.outcome?.status).toBe("failed");
        // One settler turn and its one outcome reminder; the signal never loops.
        expect(settlerCalls(harness)).toHaveLength(2);
        expect(state.tasks.task!.status).toBe("parked");
      },
    });
  });
}

const FLOW = DEFAULT_FLOWS["implement-review"]!;

function registerVerdictExemption(): void {
  it("raises no signal for an empty verdict step", () => {
    const reduction = reduceTask(
      task("a"),
      [
        implement(1, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
        checks(2),
        review(3, "approve"),
      ],
      FLOW,
    );
    expect(reduction.phase).toBe("merge");
    expect(reduction.pendingSignal).toBeUndefined();
  });
}

function registerReplyExemption(): void {
  it("raises no signal for a reply-only answer to requested changes", () => {
    const reduction = reduceTask(
      task("a"),
      [
        implement(1, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
        checks(2),
        review(3, "changes"),
        implement(4, 2, {
          tree: "tree-1",
          commit: "c2",
          base: "c0",
          outcome: {
            ending: { ending: "integrate" },
            summary: "answered",
            concerns: [],
            forward: [],
            replies: [{ finding: 1, reply: "answered in r1" }],
          },
        }),
      ],
      FLOW,
    );
    expect(reduction.phase).toBe("checks");
    expect(reduction.pendingSignal).toBeUndefined();
  });
}

function registerCarryExemption(): void {
  it("raises no signal for carried continuation work on its first turn", () => {
    const reduction = reduceTask(
      task("beta", { base: "alpha" }),
      [
        advance(1, "tree-kept", "tree-head"),
        implement(2, 1, { tree: "tree-kept", commit: "c1", base: "b0" }),
      ],
      FLOW,
    );
    expect(reduction.phase).toBe("checks");
    expect(reduction.pendingSignal).toBeUndefined();
  });
}

function registerGateDeferralExemption(): void {
  it("raises no signal for the first zero-edit gate fix, which earns one more turn", () => {
    const reduction = reduceTask(
      task("a"),
      [
        implement(1, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
        failedChecks(2),
        implement(3, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
      ],
      FLOW,
    );
    expect(reduction.phase).toBe("implement");
    expect(reduction.pendingSignal).toBeUndefined();
  });
}

function registerDeferredSignalResolves(): void {
  it("raises the signal only when the deferred red repeats, and its settler resolves it", () => {
    const records = [
      implement(1, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
      failedChecks(2),
      implement(3, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
      failedChecks(4),
    ];
    const signal = reduceTask(task("a"), records, FLOW);
    expect(signal.phase).toBe(STOPPED_TASK_SETTLER_STEP);
    expect(signal.pendingSignal).toEqual({
      kind: "empty-diff",
      evidence:
        "implement r1 committed no changes after red checks: unit (exit 1)",
    });
    expect(signal.park).toBeUndefined();

    const approved = reduceTask(
      task("a"),
      [...records, settlerVerdict(5, "approve")],
      FLOW,
    );
    expect(approved.pendingSignal).toBeUndefined();
    expect(approved.park).toBeUndefined();
    expect(approved.phase).toBe("checks");
  });
}

function registerChangesFixRound(): void {
  it("answers a settler turn's changes with the next fix round", () => {
    const reduction = reduceTask(
      task("a"),
      [
        implement(1, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
        checks(2),
        review(3, "changes"),
        implement(4, 2, { tree: "tree-1", commit: "c2", base: "c0" }),
        settlerVerdict(5, "changes", 2),
      ],
      FLOW,
    );
    expect(reduction.pendingSignal).toBeUndefined();
    expect(reduction.phase).toBe("implement");
    expect(reduction.round).toBe(3);
    expect(reduction.verdict).toBe("changes");
  });
}

describe("signal settler", () => {
  registerApproveShips();
  registerChangesContinues();
  registerRejectParks();
  registerNoOutcomeStops();
});

describe("signal exemptions", () => {
  registerVerdictExemption();
  registerReplyExemption();
  registerCarryExemption();
  registerGateDeferralExemption();
  registerDeferredSignalResolves();
  registerChangesFixRound();
});
