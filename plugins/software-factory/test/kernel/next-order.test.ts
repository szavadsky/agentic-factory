import { describe, expect, it } from "bun:test";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { derive } from "../../src/kernel/derive.js";
import { next } from "../../src/kernel/next.js";
import type { Limits, StepRecord } from "../../src/kernel/types.js";
import { implement, mergedTask, qaRecord, review } from "./derive-builders.js";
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
});
