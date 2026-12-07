import { describe, expect, it } from "bun:test";
import { derive } from "../../src/kernel/derive.js";
import { hasBlockingCrash } from "../../src/kernel/derive/state.js";
import { DECIDE_STEP } from "../../src/kernel/pending-signal.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { doneCheck, implement, redCheck, review } from "./derive-builders.js";
import { cause, rec, script, task } from "./helpers.js";

function registerDerivePart45(): void {
  it("ignores unfinished records as orphans so the step is redispatched", () => {
    const state = derive(
      [task("a")],
      [
        {
          ...rec(1),
          endedAt: undefined,
          outcome: undefined,
          usage: undefined,
          stop: undefined,
        },
      ],
    );
    expect(state.tasks.a!.status).toBe("ready");
    expect(state.tasks.a!.phase).toBe("implement");
    expect(state.tasks.a!.turns).toBe(0);
  });

  it("ignores unfinished script records instead of advancing or parking", () => {
    const state = derive(
      [task("a")],
      [
        implement(1),
        { ...doneCheck(2), endedAt: undefined },
        {
          ...script(3, {
            step: "park",
            ok: true,
            cause: cause("half written"),
          }),
          endedAt: undefined,
        },
      ],
    );
    expect(state.tasks.a!.status).toBe("ready");
    expect(state.tasks.a!.phase).toBe("checks");
    expect(state.tasks.a!.park).toBeUndefined();
  });
}

function registerDerivePart46(): void {
  it("never counts an infra stop as a turn or a round", () => {
    const state = derive(
      [task("a")],
      [
        implement(1, 1, {
          stop: { kind: "infra", cause: "quota" },
          outcome: undefined,
        }),
      ],
    );
    expect(state.tasks.a!.turns).toBe(0);
    expect(state.tasks.a!.round).toBe(1);
    expect(state.tasks.a!.phase).toBe("implement");
  });
}

function registerDerivePart47(): void {
  it("merges a review-less flow without a review and signals after repeated red merge gates", () => {
    const tasks = [task("a", { flow: "just-implement" })];
    const merging = derive(tasks, [implement(1), doneCheck(2)]);
    expect(merging.tasks.a!.phase).toBe("merge");
    expect(merging.tasks.a!.round).toBe(1);

    const fixed = derive(tasks, [
      implement(1),
      doneCheck(2),
      script(3, { step: "merge", ok: false, cause: cause("gates: unit") }),
    ]);
    expect(fixed.tasks.a!.phase).toBe("implement");
    expect(fixed.tasks.a!.round).toBe(1);
    expect(fixed.tasks.a!.gateFix).toBe(true);

    const signalled = derive(tasks, [
      implement(1),
      doneCheck(2),
      script(3, { step: "merge", ok: false, cause: cause("gates: unit") }),
      implement(4),
      doneCheck(5),
      script(6, { step: "merge", ok: false, cause: cause("gates: unit") }),
    ]);
    expect(signalled.tasks.a!.phase).toBe("decide");
    expect(signalled.tasks.a!.park).toBeUndefined();
    expect(signalled.tasks.a!.pendingSignal).toEqual({
      kind: "gates",
      evidence: "merge gates red after the gate fix: unit",
    });
    expect(signalled.tasks.a!.round).toBe(1);
  });
}

function registerDerivePart48(): void {
  it("sends a reply-only fix round after changes back to QA instead of parking", () => {
    const answered = [
      implement(1, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
      script(2, { step: "commit", ok: true, commit: "c1", tree: "tree-1" }),
      doneCheck(3),
      review(4, "changes", 1),
      script(5, { step: "commit", ok: true, commit: "c1", tree: "tree-1" }),
      implement(6, 2, {
        tree: "tree-1",
        commit: "c1",
        base: "c0",
        outcome: {
          status: "done",
          summary: "declined F1: out of scope per done-when; F2 already fixed",
          concerns: [],
          forward: [],
          replies: [
            { finding: 1, reply: "out of scope per the done-when" },
            { finding: 2, reply: "already fixed in the previous round" },
          ],
        },
      }),
    ];
    const state = derive([task("a")], answered);
    expect(state.tasks.a!.phase).toBe("checks");
    expect(state.tasks.a!.park).toBeUndefined();
    expect(state.tasks.a!.verdict).toBe("changes");
    expect(state.tasks.a!.gateFix).toBeUndefined();

    const reviewed = derive([task("a")], [...answered, doneCheck(7)]);
    expect(reviewed.tasks.a!.phase).toBe("qa");
    expect(reviewed.tasks.a!.round).toBe(2);
    expect(reviewed.tasks.a!.park).toBeUndefined();
  });
}

function registerDerivePart49(): void {
  it("raises the empty-diff signal for an empty fix after changes with no replies", () => {
    const state = derive(
      [task("a")],
      [
        implement(1, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
        script(2, { step: "commit", ok: true, commit: "c1", tree: "tree-1" }),
        doneCheck(3),
        review(4, "changes", 1),
        implement(5, 2, { tree: "tree-1", commit: "c1", base: "c0" }),
      ],
    );
    expect(state.tasks.a!.phase).toBe("decide");
    expect(state.tasks.a!.pendingSignal?.evidence).toStartWith(
      "implement r2 committed no changes",
    );
  });
}

function registerDerivePart50(): void {
  it("raises the last-call changes signal after a reply-only fix", () => {
    const flows = {
      "implement-review": {
        steps: [
          { id: "implement", prompt: "implementer", alias: "implementer" },
          {
            id: "review",
            prompt: "reviewer",
            alias: "reviewer",
            review: true,
            changeRequests: 1,
          },
        ],
      },
    };
    const state = derive(
      [task("a")],
      [
        implement(1, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
        script(2, { step: "commit", ok: true, commit: "c1", tree: "tree-1" }),
        doneCheck(3),
        review(4, "changes", 1),
        implement(5, 2, {
          tree: "tree-1",
          commit: "c1",
          base: "c0",
          outcome: {
            status: "done",
            summary: "replied without a change",
            concerns: [],
            forward: [],
            replies: [{ finding: 1, reply: "already answered" }],
          },
        }),
        doneCheck(6),
        review(7, "changes", 2),
      ],
      flows,
    );
    // The reply-only fix returns to review and consumes the single change
    // request, so the next changes is a last-call breach the decider answers.
    expect(state.tasks.a!.phase).toBe("decide");
    expect(state.tasks.a!.park).toBeUndefined();
    expect(state.tasks.a!.pendingSignal).toEqual({
      kind: "invalid-outcome",
      evidence: "changes on the last review call: review r2",
    });
    expect(state.tasks.a!.round).toBe(2);
  });
}

function registerDerivePart51(): void {
  it("sets gateFix on red task checks and names them when the repeated checks still fail", () => {
    const tasks = [task("a")];
    const prefix = [
      implement(1, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
      redCheck(2),
    ];
    const looped = derive(tasks, prefix);
    expect(looped.tasks.a!.phase).toBe("implement");
    expect(looped.tasks.a!.round).toBe(1);
    expect(looped.tasks.a!.gateFix).toBe(true);

    // The first zero-edit earns one more fix turn with no checks dispatched.
    const deferred = derive(tasks, [
      ...prefix,
      implement(3, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
    ]);
    expect(deferred.tasks.a!.phase).toBe("implement");
    expect(deferred.tasks.a!.park).toBeUndefined();
    expect(deferred.tasks.a!.pendingSignal).toBeUndefined();

    const state = derive(tasks, [
      ...prefix,
      implement(3, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
      redCheck(4),
    ]);
    expect(state.tasks.a!.phase).toBe("decide");
    expect(state.tasks.a!.park).toBeUndefined();
    expect(state.tasks.a!.pendingSignal).toEqual({
      kind: "empty-diff",
      evidence:
        "implement r1 committed no changes after red checks: unit (exit 1)",
    });
  });
}

/** `failures` alternating implement/red-check turns on a fresh tree each fix. */
function redFixCycles(failures: number): StepRecord[] {
  const records: StepRecord[] = [];
  for (let turn = 1; turn <= failures; turn += 1) {
    records.push(
      implement(2 * turn - 1, 1, {
        tree: `tree-${turn}`,
        commit: `c${turn}`,
        base: "c0",
      }),
    );
    records.push(redCheck(2 * turn));
  }
  return records;
}

function registerDerivePart52(): void {
  it("bounds task red-gate fixes and marks gateLastCall on the third fix turn before signalling on the fourth failure", () => {
    const tasks = [task("a")];
    const r3 = derive(tasks, redFixCycles(3));
    expect(r3.tasks.a!.phase).toBe("implement");
    expect(r3.tasks.a!.gateFix).toBe(true);
    expect(r3.tasks.a!.gateLastCall).toBe(true);

    // Failure 4 -> the red base signal
    const r4 = derive(tasks, redFixCycles(4));
    expect(r4.tasks.a!.phase).toBe("decide");
    expect(r4.tasks.a!.park).toBeUndefined();
    expect(r4.tasks.a!.pendingSignal).toEqual({
      kind: "gates",
      evidence: "task checks red after 3 fix turns: unit",
    });
    expect(r4.tasks.a!.gateFix).toBeUndefined();
    expect(r4.tasks.a!.gateLastCall).toBeUndefined();
  });
}

function registerDerivePart53(): void {
  it("bounds task red-gate fixes by checks step changeRequests in flow", () => {
    const tasks = [task("a")];
    const flows = {
      "implement-review": {
        steps: [
          { id: "implement", prompt: "implementer", alias: "implementer" },
          { id: "checks", changeRequests: 1 },
          { id: "review", prompt: "reviewer", alias: "reviewer", review: true },
        ],
      },
    };
    const r2 = derive(tasks, redFixCycles(2), flows);
    expect(r2.tasks.a!.phase).toBe("implement");
    expect(r2.tasks.a!.gateFix).toBe(true);
    expect(r2.tasks.a!.gateLastCall).toBe(true);

    // Failure 3 -> the red base signal
    const r3 = derive(tasks, redFixCycles(3), flows);
    expect(r3.tasks.a!.phase).toBe("decide");
    expect(r3.tasks.a!.park).toBeUndefined();
    expect(r3.tasks.a!.pendingSignal).toEqual({
      kind: "gates",
      evidence: "task checks red after 2 fix turns: unit",
    });
  });
}

function registerDerivePart54(): void {
  it("treats killed like crash in applyAgentTurn (counts turns and signals infra-repeat)", () => {
    for (const infraCause of ["crash", "killed"] as const) {
      const stop = {
        kind: "infra",
        cause: infraCause,
        details: `${infraCause} externally`,
      } as const;
      const first = derive(
        [task("a")],
        [implement(1, 1, { stop, outcome: undefined })],
      );
      expect(first.tasks.a!.turns).toBe(1);
      expect(first.tasks.a!.phase).toBe("implement");
      expect(first.tasks.a!.pendingSignal).toBeUndefined();

      const second = derive(
        [task("a")],
        [
          implement(1, 1, { stop, outcome: undefined }),
          implement(2, 1, { stop, outcome: undefined }),
        ],
      );
      expect(second.tasks.a!.turns).toBe(2);
      expect(second.tasks.a!.phase).toBe("decide");
      expect(second.tasks.a!.pendingSignal).toEqual({
        kind: "infra-repeat",
        evidence: `implement reported ${infraCause}: ${infraCause} externally twice`,
      });

      const decideParked = derive(
        [task("a")],
        [
          rec(1, { step: DECIDE_STEP, stop, outcome: undefined }),
          rec(2, { step: DECIDE_STEP, stop, outcome: undefined }),
        ],
      );
      expect(decideParked.tasks.a!.phase).toBe("parked");
      expect(decideParked.tasks.a!.park?.kind).toBe("infra-repeat");
    }
  });
}

function registerDerivePart55(): void {
  it("treats killed like crash in applyScriptFailure on flow steps", () => {
    for (const infraCause of ["crash", "killed"] as const) {
      const stop = {
        kind: "infra",
        cause: infraCause,
        details: "pre-harness abort",
      } as const;
      const first = derive(
        [task("a")],
        [script(1, { step: "implement", ok: false, stop })],
      );
      expect(first.tasks.a!.turns).toBe(1);
      expect(first.tasks.a!.phase).toBe("implement");
      expect(first.tasks.a!.pendingSignal).toBeUndefined();

      const second = derive(
        [task("a")],
        [
          script(1, { step: "implement", ok: false, stop }),
          script(2, { step: "implement", ok: false, stop }),
        ],
      );
      expect(second.tasks.a!.turns).toBe(2);
      expect(second.tasks.a!.phase).toBe("decide");
      expect(second.tasks.a!.pendingSignal).toEqual({
        kind: "infra-repeat",
        evidence: `implement reported ${infraCause}: pre-harness abort twice`,
      });
    }
    // Non-flow script steps stay free even on killed.
    const free = derive(
      [task("a")],
      [
        script(1, {
          step: "drain",
          ok: false,
          stop: { kind: "infra", cause: "killed" },
        }),
      ],
    );
    expect(free.tasks.a!.turns).toBe(0);
    expect(free.tasks.a!.pendingSignal).toBeUndefined();
  });
}

function registerDerivePart56(): void {
  it("treats killed as a blocking crash in hasBlockingCrash and blocks resume", () => {
    const decision = rec(1, {
      slug: undefined,
      step: "architect",
      iteration: 1,
      outcome: {
        status: "done",
        summary: "continue",
        concerns: [],
        forward: [],
        decision: "continue",
      },
    });
    for (const stop of [
      { kind: "infra", cause: "crash", details: "worker died" },
      { kind: "infra", cause: "killed", details: "killed externally" },
      { kind: "infra", cause: "killed" },
    ] as const) {
      const records = [
        decision,
        rec(2, { iteration: 1, ok: false, stop, outcome: undefined }),
      ];
      expect(hasBlockingCrash(records, 1)).toBe(true);
      expect(derive([task("a")], records).interrupted).toBe(false);
    }

    // Bare recovery crash still interrupts without blocking.
    const recovery = [
      decision,
      rec(2, {
        iteration: 1,
        ok: false,
        stop: { kind: "infra", cause: "crash" },
        outcome: undefined,
      }),
    ];
    expect(hasBlockingCrash(recovery, 1)).toBe(false);
    expect(derive([task("a")], recovery).interrupted).toBe(true);

    // An ingestion-phase kill also blocks resume.
    const killedIngestion = [
      script(1, {
        slug: undefined,
        step: "ingest-classify",
        iteration: 1,
        ok: true,
      }),
      rec(2, {
        slug: undefined,
        step: "architect",
        iteration: 1,
        ok: false,
        stop: { kind: "infra", cause: "killed" },
      }),
    ];
    expect(hasBlockingCrash(killedIngestion, 1)).toBe(true);
    expect(derive([task("a")], killedIngestion).interrupted).toBe(false);
  });
}

describe("derive", () => {
  registerDerivePart45();

  registerDerivePart46();

  registerDerivePart47();

  registerDerivePart48();

  registerDerivePart49();

  registerDerivePart50();

  registerDerivePart51();

  registerDerivePart52();

  registerDerivePart53();

  registerDerivePart54();

  registerDerivePart55();

  registerDerivePart56();
});
