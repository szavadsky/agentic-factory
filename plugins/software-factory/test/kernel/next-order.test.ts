import { describe, expect, it } from "bun:test";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { DEFAULT_LEASE_PRIORITY } from "../../src/core/lease-priority.js";
import { derive } from "../../src/kernel/derive.js";
import {
  next,
  REPAIR_LEASE_PRIORITY,
  taskLeasePriority,
  TESTER_LEASE_PRIORITY,
} from "../../src/kernel/next.js";
import type {
  FlowDefinition,
  Limits,
  State,
  StepRecord,
} from "../../src/kernel/types.js";
import {
  implement,
  mergedTask,
  parkTask,
  qaRecord,
  review,
} from "./derive-builders.js";
import { script, task } from "./helpers.js";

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
  iterations: 1,
  planCheckRounds: 2,
};

const check = (seq: number): StepRecord =>
  script(seq, { step: "checks", ok: true, checks: [] });

function actionSlugs(actions: ReturnType<typeof next>): string[] {
  return actions.map((action) =>
    "slug" in action ? action.slug : action.kind,
  );
}

describe("next task order priority", () => {
  it("starts unstarted tasks across epics in plan order even when the later one unblocks more and belongs to a started epic, and changing order flips the next start", () => {
    const makeTasks = (firstOrder: number, secondOrder: number) => [
      task("alpha.done", { epic: "alpha" }),
      task("alpha.second", { epic: "alpha", order: secondOrder }),
      task("zeta.first", { epic: "zeta", order: firstOrder }),
      task("dep-a", { deps: ["alpha.second"] }),
      task("dep-b", { deps: ["alpha.second"] }),
      task("dep-c", { deps: ["alpha.second"] }),
    ];
    const done = mergedTask("alpha.done", 1);

    const before = derive(makeTasks(0, 10), done, limits.flows);
    expect(next(before, limits, new Set())).toEqual([
      { kind: "step", slug: "zeta.first", step: "implement", round: 1 },
      { kind: "step", slug: "alpha.second", step: "implement", round: 1 },
    ]);

    const after = derive(makeTasks(20, 10), done, limits.flows);
    expect(next(after, limits, new Set())).toEqual([
      { kind: "step", slug: "alpha.second", step: "implement", round: 1 },
      { kind: "step", slug: "zeta.first", step: "implement", round: 1 },
    ]);
  });

  it("ranks negative and fractional order before higher values and any explicit order before unordered tasks", () => {
    const tasks = [
      task("alpha.done", { epic: "alpha" }),
      task("alpha.unordered", { epic: "alpha" }),
      task("dep-a", { deps: ["alpha.unordered"] }),
      task("dep-b", { deps: ["alpha.unordered"] }),
      task("beta.late", { epic: "beta", order: 100 }),
      task("gamma.mid", { epic: "gamma", order: 1.5 }),
      task("delta.early", { epic: "delta", order: -1 }),
    ];
    const state = derive(tasks, mergedTask("alpha.done", 1), limits.flows);
    expect(actionSlugs(next(state, limits, new Set()))).toEqual([
      "delta.early",
      "gamma.mid",
      "beta.late",
      "alpha.unordered",
    ]);
  });

  it("keeps repairs, merges, and started tasks by depth above order, and uses order to tiebreak equal depth", () => {
    const flow = "implement-qa-review";
    const tasks = [
      task("aaa.fresh", { flow, order: -10 }),
      task("bbb.impl-early", { flow, order: 1 }),
      task("ccc.impl-late", { flow, order: 5 }),
      task("ddd.qa", { flow, order: 50 }),
      task("eee.merge", { flow, order: 100 }),
      task("fff.repair", { type: CICD_REPAIR_TYPE, order: 999 }),
    ];
    const records = [
      implement(1, 1, { slug: "bbb.impl-early" }),
      { ...check(2), slug: "bbb.impl-early" },
      { ...qaRecord(3, "changes", 1, ["b:1 fix"]), slug: "bbb.impl-early" },
      implement(4, 1, { slug: "ccc.impl-late" }),
      { ...check(5), slug: "ccc.impl-late" },
      { ...qaRecord(6, "changes", 1, ["c:1 fix"]), slug: "ccc.impl-late" },
      implement(7, 1, { slug: "ddd.qa" }),
      { ...check(8), slug: "ddd.qa" },
      implement(9, 1, { slug: "eee.merge" }),
      { ...check(10), slug: "eee.merge" },
      { ...review(11, "approve"), slug: "eee.merge" },
    ];
    const state = derive(tasks, records, limits.flows);
    expect(actionSlugs(next(state, limits, new Set()))).toEqual([
      "fff.repair",
      "eee.merge",
      "ddd.qa",
      "bbb.impl-early",
      "ccc.impl-late",
      "aaa.fresh",
    ]);
  });

  it("falls back to started epic, then dependent count, then slug when order ties", () => {
    const tasks = [
      task("alpha.done", { epic: "alpha" }),
      task("zeta.in-started", { epic: "alpha", order: 5 }),
      task("beta.more-deps", { epic: "beta", order: 5 }),
      task("gamma.fewer-a", { epic: "gamma", order: 5 }),
      task("delta.fewer-b", { epic: "delta", order: 5 }),
      task("dep-1", { deps: ["beta.more-deps"] }),
      task("dep-2", { deps: ["beta.more-deps"] }),
    ];
    const state = derive(tasks, mergedTask("alpha.done", 1), limits.flows);
    expect(actionSlugs(next(state, limits, new Set()))).toEqual([
      "zeta.in-started",
      "beta.more-deps",
      "delta.fewer-b",
      "gamma.fewer-a",
    ]);
  });

  it("sorts ready tasks in the same order as next for valid orders and landing states", () => {
    const flow = "implement-review";
    const tasks = [
      task("aaa.fresh-1", { flow, order: 1 }),
      task("bbb.fresh-5", { flow, order: 5 }),
      task("ccc.fresh-unordered", { flow }),
      task("ddd.repair", { flow, type: CICD_REPAIR_TYPE, order: 999 }),
      task("base.parked", { flow, order: 20 }),
      task("eee.continuation", { flow, base: "base.parked", order: 9 }),
      task("fff.started-impl", { flow, order: 4 }),
      task("ggg.started-merge", { flow, order: 2 }),
    ];
    const records = [
      parkTask("base.parked", 1),
      implement(2, 1, { slug: "fff.started-impl" }),
      implement(3, 1, { slug: "ggg.started-merge" }),
      { ...check(4), slug: "ggg.started-merge" },
      { ...review(5, "approve"), slug: "ggg.started-merge" },
    ];
    const state = derive(tasks, records, limits.flows);
    const nextOrder = actionSlugs(next(state, limits, new Set()));
    const rankOf = (slug: string) =>
      taskLeasePriority(state.tasks[slug]!, limits.flows, state.tasks);
    for (let index = 1; index < nextOrder.length; index += 1) {
      expect(rankOf(nextOrder[index - 1]!)).toBeLessThan(
        rankOf(nextOrder[index]!),
      );
    }
  });

  it("strictly orders distinct finite plan orders that floating-point compression would tie", () => {
    const state = derive(
      [task("alpha.zero", { order: 0 }), task("beta.tiny", { order: 1e-20 })],
      [],
      limits.flows,
    );
    expect(actionSlugs(next(state, limits, new Set()))).toEqual([
      "alpha.zero",
      "beta.tiny",
    ]);
    const zero = state.tasks["alpha.zero"]!;
    const tiny = state.tasks["beta.tiny"]!;
    expect(taskLeasePriority(zero, limits.flows, state.tasks)).toBeLessThan(
      taskLeasePriority(tiny, limits.flows, state.tasks),
    );
    expect(taskLeasePriority(zero, limits.flows)).toBeLessThan(
      taskLeasePriority(tiny, limits.flows),
    );
  });

  it("encodes repair, started depth, unstarted order, default, and tester bands for extreme depths and orders", () => {
    const steps = Array.from({ length: 999 }, (_, index) => ({
      id: `step-${index}`,
      prompt: "implementer",
      alias: "implementer",
    }));
    const flows = {
      deep: { steps },
    } as unknown as Record<string, FlowDefinition>;
    const taskRank = (
      patch: Partial<{
        type: string;
        started: boolean;
        phase: string;
        order: number;
      }>,
      orders?: readonly number[],
    ) =>
      taskLeasePriority(
        {
          type: "development",
          started: false,
          phase: "step-0",
          flow: "deep",
          ...patch,
        },
        flows,
        orders === undefined
          ? undefined
          : (Object.fromEntries(
              orders.map((order, index) => [`order-${index}`, { order }]),
            ) as unknown as State["tasks"]),
      );
    const repair = taskRank({
      type: CICD_REPAIR_TYPE,
      started: true,
      phase: "merge",
      order: 999,
    });
    const deep = taskRank({ started: true, phase: "merge", order: 0 });
    const shallow = taskRank({ started: true, phase: "step-0", order: 0 });
    const planned = taskRank({ order: 1 });
    const unordered = taskRank({});
    expect(repair).toBe(REPAIR_LEASE_PRIORITY);
    expect(repair).toBeLessThan(deep);
    expect(deep).toBeLessThan(shallow);
    expect(shallow).toBeLessThan(planned);
    expect(planned).toBeLessThan(unordered);
    expect(unordered).toBeLessThan(DEFAULT_LEASE_PRIORITY);
    expect(DEFAULT_LEASE_PRIORITY).toBe(0);
    expect(DEFAULT_LEASE_PRIORITY).toBeLessThan(TESTER_LEASE_PRIORITY);
    for (const [lo, hi] of [
      [-Number.MAX_VALUE, -1e100],
      [-1, 0],
      [0, 1],
      [1e100, Number.MAX_VALUE],
    ] as const) {
      const low = taskRank({ order: lo }, [lo, hi]);
      const high = taskRank({ order: hi }, [lo, hi]);
      expect(low).toBeLessThan(high);
      expect(high).toBeLessThan(DEFAULT_LEASE_PRIORITY);
      expect(low).toBeGreaterThan(shallow);
    }
  });
});
