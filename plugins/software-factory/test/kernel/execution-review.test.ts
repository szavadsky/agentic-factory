import { describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import { derive } from "../../src/kernel/derive.js";
import { executionReviewBrief } from "../../src/kernel/execution-review-brief.js";
import { executionReviewDue } from "../../src/kernel/execution-review-due.js";
import type { ExecutionReviewDueInput } from "../../src/kernel/execution-review-types.js";
import { waitingFollowUpSlugs } from "../../src/kernel/follow-up-review.js";
import type {
  ExecutionReviewConfig,
  StepRecord,
  TaskFile,
} from "../../src/kernel/types.js";
import { reviewOutcome, reviewRecord } from "./execution-review-helpers.js";
import { cause, rec, script, task } from "./helpers.js";
import { shippedFlows } from "./shipped-flows.js";
import { outcome } from "./test-env.js";

const CONFIG: ExecutionReviewConfig = {
  at: 20,
  ended: 1,
  parked: 4,
  raised: 2,
  milestone: 5,
  derived: 0,
};

function input(
  tasks: TaskFile[],
  records: StepRecord[],
  config: ExecutionReviewConfig | undefined = CONFIG,
  extra: Partial<ExecutionReviewDueInput> = {},
): ExecutionReviewDueInput {
  const state = derive(tasks, records, shippedFlows());
  return {
    records,
    tasks,
    state,
    config,
    flows: shippedFlows(),
    followUps: waitingFollowUpSlugs(tasks, records, state),
    idle: false,
    ...extra,
  };
}

describe("execution review: when it is due", () => {
  const consult = (seq: number, patch: Partial<StepRecord> = {}) =>
    rec(seq, {
      slug: undefined,
      step: "architect",
      launchReason: "concerns",
      outcome: outcome({ decision: "continue" }),
      ...patch,
    });
  const merged = (seq: number, slug: string) =>
    script(seq, { slug, step: "merge", ok: true });
  const notRun = (seq: number, patch: Partial<StepRecord> = {}) =>
    reviewRecord(seq, { outcome: undefined, ...patch });

  it("adds up what happened since his last look", () => {
    const tasks = [
      task("a", { milestone: "m1" }),
      task("b", { milestone: "m1" }),
      task("later", { milestone: "m1", deferred: "the goal stands without" }),
      task("c"),
    ];
    const score = (...records: StepRecord[]) =>
      executionReviewDue(
        input(tasks, records, {
          at: 99_999,
          ended: 1,
          parked: 10,
          raised: 100,
          milestone: 1_000,
          derived: 10_000,
        }),
      ).score;
    const planned = rec(2, { slug: undefined, step: "pm", outcome: outcome() });
    const finished = script(2, { slug: "b", step: "finish", ok: true });
    const parked = script(1, {
      slug: "c",
      step: "park",
      ok: true,
      cause: cause("gates: red"),
    });
    const upscoped = rec(1, {
      slug: "c",
      outcome: outcome({ concerns: [{ kind: "upscope", text: "more" }] }),
    });
    expect(score(merged(1, "a"))).toBe(1);
    expect(score(merged(1, "a"), finished)).toBe(1_002);
    expect(score(parked)).toBe(10);
    expect(score(upscoped)).toBe(100);
    expect(score(consult(1), planned)).toBe(10_000);
    expect(score(consult(1, { launchReason: "consult" }), planned)).toBe(0);
    expect(score(consult(1, { step: "subarchitect" }), planned)).toBe(10_000);
    expect(score(merged(1, "a"), notRun(2))).toBe(0);
    expect(
      score(merged(1, "a"), notRun(2, { stop: { kind: "cancelled" } })),
    ).toBe(1);
    expect(
      score(
        merged(1, "a"),
        notRun(2, {
          stop: { kind: "infra", cause: "crash" },
          orphan: { closedBy: "recovery", at: "" } as never,
        }),
      ),
    ).toBe(1);
    expect(score(merged(1, "a"), consult(2), merged(3, "c"))).toBe(1);
  });

  it("calls him at the threshold, and never by score without one", () => {
    const called = (config: ExecutionReviewConfig | undefined) =>
      executionReviewDue({
        ...input([task("a"), task("b")], [merged(1, "a")]),
        config,
      }).cause;
    expect(called({ ...CONFIG, at: 1 })).toBe("score 1 of 1");
    expect(called({ ...CONFIG, at: 2 })).toBeUndefined();
    expect(called({ ...CONFIG, at: 0 })).toBeUndefined();
    expect(called(undefined)).toBeUndefined();
  });

  describe("what waits for him", () => {
    const text = "the store cannot hold both";
    const id = recordedConcernId({ kind: "risk", text });
    const raised = (seq: number) =>
      rec(seq, {
        slug: "a",
        outcome: outcome({
          concerns: [{ kind: "risk", text, evidence: `run ${seq}` }],
        }),
      });
    const past = [raised(1), merged(2, "a")];
    const called = (
      tasks: TaskFile[],
      records: StepRecord[] = [],
      extra: Partial<ExecutionReviewDueInput> = {},
    ) =>
      executionReviewDue(
        input([task("a"), ...tasks], [...past, ...records], CONFIG, extra),
      ).cause;

    it("calls him at once for a concern that holds other work up, once per new evidence", () => {
      const passed = (slugs: string[]) => ({
        holds: [{ steer: id, slugs, goal: false }],
      });
      const seen = notRun(3, { shownConcerns: [id] });
      const b = [task("b")];
      expect(called(b, [], passed([]))).toBeUndefined();
      expect(called(b, [], passed(["b"]))).toContain(id);
      expect(called(b, [seen], passed(["b"]))).toBeUndefined();
      expect(called(b, [seen, raised(4)], passed(["b"]))).toContain(id);
    });

    it("calls him at once for a follow-up that others wait for or nothing else can start beside", () => {
      const fix = task("fix", { source: "concern: 1", concerns: [id] });
      const seen = notRun(3, { followUpReviewSlugs: ["fix"] });
      expect(called([fix, task("b")])).toBeUndefined();
      expect(called([fix, task("b", { deps: ["fix"] })])).toContain("fix");
      expect(called([fix])).toBeUndefined();
      expect(called([fix], [], { idle: true })).toContain("fix");
      expect(called([fix], [seen], { idle: true })).toBeUndefined();
    });
  });
});

describe("execution review: brief", () => {
  it("lists ended tasks with remarkables, open tasks, holds, passed concerns, last reasons and a standing call", () => {
    const id = recordedConcernId({ kind: "risk", text: "brief bug" });
    const tasks = [
      task("done", { milestone: "m1" }),
      task("open", {
        title: "Open title",
        milestone: "m2",
        tier: "fast",
        order: 3,
        deps: ["done"],
        source: "plan: x",
      }),
      task("held", { onHold: "ask the architect?" }),
      task("later", { deferred: "not now" }),
      task("fix", { source: "concern: 1" }),
    ];
    const records = [
      reviewRecord(1, {
        outcome: reviewOutcome({
          decisions: [
            { slug: "open", decision: "change", reason: "sharper cut" },
          ],
          concerns: [],
          consult: "brief",
          ask: "decide the split",
        }),
      }),
      rec(2, {
        slug: "done",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "wrote it",
          remarkables: ["remark-author"],
        }),
      }),
      rec(3, {
        slug: "done",
        step: "review",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "shipped it",
          remarkables: ["remark-reviewer"],
        }),
      }),
      script(4, { slug: "done", step: "merge", ok: true }),
      rec(5, {
        slug: "open",
        outcome: outcome({
          ending: { ending: "integrate" },
          concerns: [{ kind: "risk", text: "brief bug", evidence: "x" }],
        }),
      }),
    ];
    const state = derive(tasks, records, shippedFlows());
    const holds = [{ steer: id, slugs: ["open"], goal: false }];
    const brief = executionReviewBrief({
      records,
      tasks,
      state,
      holds,
      derived: deriveConcerns(records, { tasks, holds }),
    });
    for (const token of [
      "done",
      "merged",
      "m1",
      "shipped it",
      "remark-author",
      "remark-reviewer",
      "open",
      "Open title",
      "status: ready",
      "milestone: m2",
      "type: development",
      "tier: fast",
      "order: 3",
      "deps: done",
      "origin: plan: x",
      "turns: 0",
      "waits for your approval",
      "held: ask the architect?",
      "later: not now",
      id,
      "risk",
      "brief bug",
      "raiser",
      "blocks: open",
      "sharper cut",
      "consult: brief",
      "decide the split",
    ]) {
      expect(brief, token).toContain(token);
    }
  });

  it("lists every undecided concern, however many, and says which the PM has not sorted", () => {
    const concerns = Array.from({ length: 40 }, (_, index) => ({
      kind: "risk" as const,
      text: `risk ${index}`,
      evidence: "x",
    }));
    const records = [rec(1, { slug: "a", outcome: outcome({ concerns }) })];
    const ids = concerns.map((concern) => recordedConcernId(concern));
    const holds = ids
      .slice(1)
      .map((steer) => ({ steer, slugs: [], goal: false }));
    const tasks = [task("a")];
    const brief = executionReviewBrief({
      records,
      tasks,
      state: derive(tasks, records, shippedFlows()),
      holds,
      derived: deriveConcerns(records, { tasks, holds }),
    });
    expect(ids.filter((id) => !brief.includes(id))).toEqual([]);
    expect(brief.match(/not sorted/g)).toHaveLength(1);
  });
});
