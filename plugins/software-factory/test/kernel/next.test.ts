import { describe, expect, it } from "bun:test";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { derive } from "../../src/kernel/derive.js";
import { next } from "../../src/kernel/next.js";
import type { Limits, StepRecord } from "../../src/kernel/types.js";
import { DECIDE_STEP } from "../../src/kernel/pending-signal.js";
import { rec, script, task, cause } from "./helpers.js";
import { implement, mergedTask, qaRecord, review } from "./derive-builders.js";

const limits: Limits = {
  flows: {
    "implement-review": {
      steps: [
        { id: "implement", prompt: "implementer", alias: "implementer" },
        {
          id: "review",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          changeRequests: 2,
        },
      ],
    },
    spike: {
      steps: [
        { id: "implement", prompt: "implementer", alias: "implementer" },
        {
          id: "review",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          changeRequests: 0,
        },
      ],
    },
  },
  iterations: 1,
  planCheckRounds: 2,
};

/** This file tests `next` against its own flow; derive with the same flow. */
function deriveFlow(
  tasks: Parameters<typeof derive>[0],
  records: StepRecord[],
) {
  return derive(tasks, records, limits.flows);
}

const check = (seq: number): StepRecord =>
  script(seq, { step: "checks", ok: true, checks: [] });

describe("next", () => {
  registerNextPart1();
  registerNextPart2();
  registerNextPart3();
  registerNextPart4();
  registerNextPart5();
  registerNextPart6();
  registerNextPart7();
});

function registerNextPart1(): void {
  it("asks for the boundary when there is nothing to do", () => {
    const actions = next(deriveFlow([task("a")], []), limits, new Set());
    expect(actions.map((a) => a.kind)).toEqual(["step"]);
    expect(next(deriveFlow([], []), limits, new Set())).toEqual([
      { kind: "boundary" },
    ]);
  });

  it("exits only on a terminal goal", () => {
    const done = deriveFlow(
      [],
      [
        rec(1, {
          slug: undefined,
          step: "architect",
          outcome: {
            status: "done",
            summary: "done",
            concerns: [],
            forward: [],
            decision: "done",
          },
        }),
      ],
    );
    expect(next(done, limits, new Set())).toEqual([
      { kind: "exit", reason: "goal done" },
    ]);
  });
}

function registerNextPart2(): void {
  it("dispatches implement, then review, then merge for an approving flow", () => {
    expect(next(deriveFlow([task("a")], []), limits, new Set())).toEqual([
      { kind: "step", slug: "a", step: "implement", round: 1 },
    ]);
    const reviewing = deriveFlow([task("a")], [implement(1), check(2)]);
    expect(next(reviewing, limits, new Set())).toEqual([
      { kind: "step", slug: "a", step: "review", round: 1 },
    ]);
    const merging = deriveFlow(
      [task("a")],
      [implement(1), check(2), review(3, "approve")],
    );
    expect(next(merging, limits, new Set())).toEqual([
      { kind: "merge", slug: "a" },
    ]);
  });

  it("finishes a spike instead of merging it", () => {
    const spike = task("s", { kind: "spike", flow: "spike" });
    const state = deriveFlow(
      [spike],
      [
        implement(1, 1, { slug: "s" }),
        { ...check(2), slug: "s" },
        { ...review(3, "approve"), slug: "s" },
      ],
    );
    expect(next(state, limits, new Set())).toEqual([
      { kind: "finish", slug: "s" },
    ]);
  });
}

function registerNextPart3(): void {
  it("routes changes on the last call to the decider and merges a last-call approve", () => {
    const lastCallChanges = deriveFlow(
      [task("a")],
      [
        implement(1),
        check(2),
        review(3, "changes", 1),
        implement(4, 2),
        check(5),
        review(6, "changes", 2),
        implement(7, 3),
        check(8),
        review(9, "changes", 3),
      ],
    );
    expect(lastCallChanges.tasks.a!.phase).toBe(DECIDE_STEP);
    expect(lastCallChanges.tasks.a!.park).toBeUndefined();
    expect(next(lastCallChanges, limits, new Set())).toEqual([
      { kind: "step", slug: "a", step: DECIDE_STEP, round: 3 },
    ]);

    const lastCallApprove = deriveFlow(
      [task("a")],
      [
        implement(1),
        check(2),
        review(3, "changes", 1),
        implement(4, 2),
        check(5),
        review(6, "changes", 2),
        implement(7, 3),
        check(8),
        review(9, "approve", 3),
      ],
    );
    expect(lastCallApprove.tasks.a!.round).toBe(3);
    expect(next(lastCallApprove, limits, new Set())).toEqual([
      { kind: "merge", slug: "a" },
    ]);
  });
}

function registerNextPart4(): void {
  it("does not redispatch a task that is already running", () => {
    const state = deriveFlow([task("a")], []);
    expect(next(state, limits, new Set(["a"]))).toEqual([]);
  });

  it("does not dispatch a task whose dependency is parked", () => {
    const state = deriveFlow(
      [task("a"), task("b", { deps: ["a"] })],
      [script(1, { step: "park", ok: true, cause: cause("review rejected") })],
    );
    expect(state.tasks.b!.status).toBe("pending");
    expect(next(state, limits, new Set())).toEqual([{ kind: "boundary" }]);
  });

  it("parks a task whose configured flow is missing", () => {
    const action = next(
      deriveFlow([task("a", { flow: "nope" })], []),
      limits,
      new Set(),
    )[0]!;
    expect(action.kind).toBe("park");
  });

  it("starts a `base:` continuation's first turn whatever its chain spent", () => {
    const tasks = [task("a"), task("b", { base: "a" })];
    const state = deriveFlow(tasks, [
      implement(1),
      check(2),
      review(3, "changes", 1),
      implement(4, 2),
    ]);
    expect(state.tasks.a!.turns).toBeGreaterThan(0);
    expect(state.tasks.b!.turns).toBe(0);
    expect(
      next(state, limits, new Set()).filter(
        (action) => action.kind === "step" && action.slug === "b",
      ),
    ).toEqual([{ kind: "step", slug: "b", step: "implement", round: 1 }]);
  });
}

function registerNextPart5(): void {
  it("keeps a revised task's kept work started for dispatch order", () => {
    const state = deriveFlow(
      [
        task("a", { revision: 1 }),
        task("b"),
        task("c", { deps: ["b"] }),
        task("d", { deps: ["b"] }),
      ],
      [
        implement(1),
        script(2, { step: "park", ok: true, cause: cause("revised") }),
      ],
    );
    expect(state.tasks.a!.status).toBe("ready");
    expect(
      next(state, limits, new Set()).filter((action) => action.kind === "step"),
    ).toEqual([
      { kind: "step", slug: "a", step: "implement", round: 1 },
      { kind: "step", slug: "b", step: "implement", round: 1 },
    ]);
  });
}

/**
 * The flow with the optional resolve step, which a conflict's one resolve turn
 * needs: the base flow has none, so a conflict raises the decider's signal.
 */
const resolveLimits: Limits = {
  ...limits,
  flows: {
    ...limits.flows,
    "implement-review": {
      steps: [
        ...limits.flows["implement-review"]!.steps,
        { id: "resolve", prompt: "steward", alias: "steward" },
      ],
    },
  },
};

/** Records through a review approval: the task's next action is its merge. */
function mergeReady(seq: number, slug: string): StepRecord[] {
  return [
    implement(seq, 1, { slug }),
    { ...check(seq + 1), slug },
    { ...review(seq + 2, "approve"), slug },
  ];
}

function registerNextPart6(): void {
  it("serves a ready merge and a park continuation before two fresh tasks with one slot", () => {
    const tasks = [
      task("zeta-merge"),
      task("omega-parked"),
      task("zeta-cont", { base: "omega-parked" }),
      task("alpha-fresh"),
      task("beta-fresh"),
      task("dep-a", { deps: ["alpha-fresh"] }),
      task("dep-b", { deps: ["alpha-fresh"] }),
    ];
    const records = [
      ...mergeReady(1, "zeta-merge"),
      script(4, {
        slug: "omega-parked",
        step: "park",
        ok: true,
        cause: cause("empty-diff: no changes"),
      }),
    ];
    const state = deriveFlow(tasks, records);
    expect(state.tasks["zeta-merge"]!.phase).toBe("merge");
    expect(state.tasks["omega-parked"]!.status).toBe("parked");
    expect(state.tasks["zeta-cont"]!.base).toBe("omega-parked");
    expect(next(state, limits, new Set())).toEqual([
      { kind: "merge", slug: "zeta-merge" },
      { kind: "step", slug: "zeta-cont", step: "implement", round: 1 },
      { kind: "step", slug: "alpha-fresh", step: "implement", round: 1 },
      { kind: "step", slug: "beta-fresh", step: "implement", round: 1 },
    ]);
  });

  it("orders a conflict resolve, a gate-failure rerun and a decide unblock ahead of fresh work", () => {
    const fresh = [task("alpha-fresh"), task("beta-fresh")];
    const merged = mergeReady(1, "zeta");
    const conflict = script(4, {
      slug: "zeta",
      step: "merge",
      ok: false,
      cause: cause("conflict: plan.md"),
    });

    const resolving = derive(
      [task("zeta"), ...fresh],
      [...merged, conflict],
      resolveLimits.flows,
    );
    expect(resolving.tasks.zeta!.phase).toBe("resolve");
    expect(next(resolving, resolveLimits, new Set())[0]).toEqual({
      kind: "step",
      slug: "zeta",
      step: "resolve",
      round: 1,
    });

    const gateFailed = deriveFlow(
      [task("zeta"), ...fresh],
      [
        ...merged,
        script(4, {
          slug: "zeta",
          step: "merge",
          ok: false,
          cause: cause("gates: unit"),
        }),
      ],
    );
    expect(gateFailed.tasks.zeta!.gateFix).toBe(true);
    expect(next(gateFailed, limits, new Set())[0]).toEqual({
      kind: "step",
      slug: "zeta",
      step: "implement",
      round: 1,
    });

    const unblocked = deriveFlow(
      [task("zeta"), ...fresh],
      [...merged, conflict],
    );
    expect(unblocked.tasks.zeta!.pendingSignal?.kind).toBe("conflict");
    expect(next(unblocked, limits, new Set())[0]).toEqual({
      kind: "step",
      slug: "zeta",
      step: DECIDE_STEP,
      round: 1,
    });
  });

  it("does not treat a `base:` task as merge-side before its base task is parked", () => {
    const state = deriveFlow(
      [task("alpha"), task("beta", { base: "alpha" })],
      [],
    );
    expect(state.tasks.alpha!.status).toBe("ready");
    expect(next(state, limits, new Set())).toEqual([
      { kind: "step", slug: "alpha", step: "implement", round: 1 },
      { kind: "step", slug: "beta", step: "implement", round: 1 },
    ]);
  });
}

/** The delivery flow with a QA acceptance step between implement and review. */
const qaLimits: Limits = {
  ...limits,
  flows: {
    ...limits.flows,
    "implement-qa-review": {
      steps: [
        { id: "implement", prompt: "implementer", alias: "implementer" },
        {
          id: "qa",
          prompt: "qa",
          alias: "qa",
          qa: true,
          changeRequests: 2,
        },
        {
          id: "review",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          changeRequests: 2,
        },
      ],
    },
  },
};

function registerNextPart7(): void {
  it("dispatches the deepest started task first: review before QA before implement", () => {
    const flow = "implement-qa-review";
    const tasks = [
      task("zulu", { flow }),
      task("mike", { flow }),
      task("alpha", { flow }),
    ];
    const records = [
      implement(1, 1, { slug: "zulu" }),
      { ...check(2), slug: "zulu" },
      { ...qaRecord(3, "accept"), slug: "zulu" },
      { ...check(4), slug: "zulu" },
      implement(5, 1, { slug: "mike" }),
      { ...check(6), slug: "mike" },
      implement(7, 1, { slug: "alpha" }),
      { ...check(8), slug: "alpha" },
      {
        ...qaRecord(9, "changes", 1, ["alpha.txt:1 needs work"]),
        slug: "alpha",
      },
    ];
    const state = derive(tasks, records, qaLimits.flows);
    expect(state.tasks.zulu!.phase).toBe("review");
    expect(state.tasks.mike!.phase).toBe("qa");
    expect(state.tasks.alpha!.phase).toBe("implement");
    expect(next(state, qaLimits, new Set())).toEqual([
      { kind: "step", slug: "zulu", step: "review", round: 1 },
      { kind: "step", slug: "mike", step: "qa", round: 1 },
      { kind: "step", slug: "alpha", step: "implement", round: 2 },
    ]);
  });

  it("in a saga prefers an unstarted task of the epic that already has a merged task", () => {
    const tasks = [
      task("alpha-done", { epic: "alpha" }),
      task("zeta-next", { epic: "alpha" }),
      task("beta-next", { epic: "beta" }),
    ];
    const state = deriveFlow(tasks, mergedTask("alpha-done", 1));
    expect(state.tasks["alpha-done"]!.status).toBe("merged");
    expect(state.tasks["zeta-next"]!.started).toBe(false);
    expect(state.tasks["beta-next"]!.started).toBe(false);
    expect(next(state, limits, new Set())).toEqual([
      { kind: "step", slug: "zeta-next", step: "implement", round: 1 },
      { kind: "step", slug: "beta-next", step: "implement", round: 1 },
    ]);
  });

  it("in a saga prefers a started-epic task over a fresh-epic task that unblocks more dependents", () => {
    const tasks = [
      task("alpha-done", { epic: "alpha" }),
      task("zeta-next", { epic: "alpha" }),
      task("beta-next", { epic: "beta" }),
      task("dep-a", { deps: ["beta-next"] }),
      task("dep-b", { deps: ["beta-next"] }),
      task("dep-c", { deps: ["zeta-next"] }),
    ];
    const state = deriveFlow(tasks, mergedTask("alpha-done", 1));
    expect(state.tasks["alpha-done"]!.status).toBe("merged");
    expect(state.tasks["zeta-next"]!.started).toBe(false);
    expect(state.tasks["beta-next"]!.started).toBe(false);
    expect(state.tasks["dep-a"]!.status).toBe("pending");
    expect(state.tasks["dep-b"]!.status).toBe("pending");
    expect(state.tasks["dep-c"]!.status).toBe("pending");
    expect(next(state, limits, new Set())).toEqual([
      { kind: "step", slug: "zeta-next", step: "implement", round: 1 },
      { kind: "step", slug: "beta-next", step: "implement", round: 1 },
    ]);
  });

  it("prefers a milestone member that unblocks a milestone dependent", () => {
    const tasks = [
      task("aaa-lone"),
      task("m1-alpha", { milestone: "m1" }),
      task("m1-beta", { milestone: "m1" }),
      task("release", { deps: ["m1"] }),
    ];
    const state = deriveFlow(tasks, []);
    expect(state.tasks["release"]!.status).toBe("pending");
    expect(next(state, limits, new Set())).toEqual([
      { kind: "step", slug: "m1-alpha", step: "implement", round: 1 },
      { kind: "step", slug: "m1-beta", step: "implement", round: 1 },
      { kind: "step", slug: "aaa-lone", step: "implement", round: 1 },
    ]);
  });

  it("dispatches a CI/CD repair task before merge-side work", () => {
    const tasks = [
      task("aaa-merge"),
      task("zzz-repair", { type: CICD_REPAIR_TYPE }),
    ];
    const state = deriveFlow(tasks, mergeReady(1, "aaa-merge"));
    expect(state.tasks["aaa-merge"]!.phase).toBe("merge");
    expect(next(state, limits, new Set())).toEqual([
      { kind: "step", slug: "zzz-repair", step: "implement", round: 1 },
      { kind: "merge", slug: "aaa-merge" },
    ]);
  });
}
