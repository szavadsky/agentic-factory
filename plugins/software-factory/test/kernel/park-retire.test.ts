import { describe, expect, it } from "bun:test";
import { renderDashboard } from "../../src/kernel/dashboard.js";
import { derive } from "../../src/kernel/derive.js";
import {
  stallStageNeeds,
  undecidedParked,
} from "../../src/kernel/dispatch-holds.js";
import { reportView } from "../../src/kernel/report-view.js";
import { buildStatus } from "../../src/kernel/status.js";
import { stewardParks } from "../../src/kernel/steward/candidates.js";
import type { KernelRuntime, StepRecord } from "../../src/kernel/types.js";
import { cause, rec, script, task } from "./helpers.js";

const park = (slug: string, seq: number, iteration = 1): StepRecord =>
  script(seq, {
    slug,
    step: "park",
    ok: true,
    iteration,
    cause: cause("gates: unit"),
  });

const merge = (slug: string, seq: number): StepRecord =>
  script(seq, { slug, step: "merge", ok: true, commit: `commit-${slug}` });

const failedMerge = (slug: string, seq: number): StepRecord =>
  script(seq, {
    slug,
    step: "merge",
    ok: false,
    cause: cause("gates: unit"),
  });

const implement = (slug: string, seq: number): StepRecord =>
  rec(seq, {
    slug,
    step: "implement",
    outcome: {
      status: "done",
      summary: "implemented",
      concerns: [],
      forward: [],
    },
  });

const stallRoutes = (
  seq: number,
  routes: string[],
  ok = true,
  iteration = 1,
): StepRecord => {
  return {
    ...script(seq, {
      slug: undefined,
      step: "stall-routes",
      ok,
      iteration,
      ...(ok ? {} : { cause: cause("invalid-outcome: ladder exhausted") }),
    }),
    ...(ok
      ? {
          outcome: {
            status: "done",
            summary: "stall routed",
            concerns: [],
            forward: [],
            stallRoutes: routes.map((slug) => ({
              slug,
              action: "leave",
              reason: "left for later",
            })),
          },
        }
      : {}),
  } as StepRecord;
};

const pmValidateRejection = (seq: number, iteration = 1): StepRecord =>
  script(seq, {
    slug: undefined,
    step: "pm-validate",
    ok: false,
    iteration,
    cause: cause(
      'invalid-outcome: slug "a" is held by a pending steer; amend is refused',
    ),
  });

const pmSeenAmend = (seq: number, iteration = 1): StepRecord =>
  rec(seq, {
    slug: undefined,
    step: "pm",
    iteration,
    outcome: {
      status: "done",
      summary: "stall routed",
      concerns: [],
      forward: [],
      stallRoutes: [
        { slug: "a", action: "amend", reason: "amend pending steer" },
      ],
    },
  }) as StepRecord;

describe("park retirement", () => {
  it("retires a park when a task naming it as base merges after the park", () => {
    const tasks = [
      task("base"),
      task("base-next", { base: "base", deps: ["base"] }),
      task("after", { deps: ["base"] }),
    ];
    const state = derive(tasks, [park("base", 1), merge("base-next", 2)]);

    expect(state.tasks.base!.status).toBe("parked");
    expect(state.tasks.base!.supersededBy).toBe("base-next");
    expect(state.tasks.after!.status).toBe("ready");
  });

  it("does not retire a park from a merge recorded before it", () => {
    const tasks = [task("base"), task("base-next", { base: "base" })];
    const state = derive(tasks, [merge("base-next", 1), park("base", 2)]);

    expect(state.tasks["base-next"]!.status).toBe("merged");
    expect(state.tasks.base!.supersededBy).toBeUndefined();
  });

  it("leaves a park with no base continuation alone", () => {
    const state = derive([task("solo")], [park("solo", 1)]);

    expect(state.tasks.solo!.status).toBe("parked");
    expect(state.tasks.solo!.supersededBy).toBeUndefined();
  });
});

describe("park retirement merge evidence", () => {
  it("leaves the park live when the continuation's merge is not sealed", () => {
    const tasks = [task("base"), task("base-next", { base: "base" })];
    const open = script(2, {
      slug: "base-next",
      step: "merge",
      ok: true,
      endedAt: undefined,
    });
    const state = derive(tasks, [park("base", 1), open]);

    expect(state.tasks["base-next"]!.status).toBe("ready");
    expect(state.tasks.base!.supersededBy).toBeUndefined();
  });

  it("leaves the park live when the continuation's merge did not verify", () => {
    const tasks = [task("base"), task("base-next", { base: "base" })];
    const state = derive(tasks, [park("base", 1), failedMerge("base-next", 2)]);

    expect(state.tasks["base-next"]!.status).not.toBe("merged");
    expect(state.tasks.base!.supersededBy).toBeUndefined();
  });
});

describe("park retirement along a base chain", () => {
  it("retires every park whose transitive continuation merges", () => {
    const tasks = [
      task("first"),
      task("second", { base: "first" }),
      task("third", { base: "second" }),
    ];
    const state = derive(tasks, [
      park("first", 1),
      park("second", 2),
      merge("third", 3),
    ]);

    expect(state.tasks.first!.supersededBy).toBe("third");
    expect(state.tasks.second!.supersededBy).toBe("third");
  });

  it("leaves the park live while the continuation's branch has not merged", () => {
    const tasks = [task("base"), task("base-next", { base: "base" })];
    const state = derive(tasks, [park("base", 1), implement("base-next", 2)]);

    expect(state.tasks["base-next"]!.status).toBe("ready");
    expect(state.tasks.base!.supersededBy).toBeUndefined();
  });

  it("keeps a retired slug parked and derives the same state twice", () => {
    const tasks = [task("base"), task("base-next", { base: "base" })];
    const records = [park("base", 1), merge("base-next", 2)];
    const first = derive(tasks, records);
    const second = derive(tasks, records);

    expect(first.tasks.base).toEqual(second.tasks.base);
    expect(first.tasks.base!.status).toBe("parked");
  });
});

describe("status distance and dashboard", () => {
  it("moves a retired park out of parked counts while a live park stays", () => {
    const tasks = [
      task("base"),
      task("base-next", { base: "base" }),
      task("live"),
      task("open"),
    ];
    const records = [park("base", 1), merge("base-next", 2), park("live", 3)];
    const state = derive(tasks, records);
    const status = buildStatus({
      goal: "demo",
      state,
      tasks,
      records,
      updatedAt: "2026-01-02T03:04:05.000Z",
    });

    expect(status.tasks.parked.map((entry) => entry.slug)).toEqual(["live"]);
    expect(status.tasks.superseded.map((entry) => entry.slug)).toEqual([
      "base",
    ]);
    expect(status.tasks.superseded[0]!.supersededBy).toBe("base-next");
    expect(status.distance.parks).toEqual(["live"]);
    expect(reportView({ state }).distance.parks).toEqual(["live"]);

    const html = renderDashboard(status);
    expect(html).toContain("1 merged");
    expect(html).toContain("1 parked");
    expect(html).not.toContain('task-base"');
  });
});

describe("retired park consumers", () => {
  it("settles an epic holding a retired park and offers it no PM or steward turn", () => {
    const tasks = [
      task("base", { epic: "auth" }),
      task("base-next", { base: "base", epic: "auth" }),
    ];
    const records = [park("base", 1), merge("base-next", 2)];
    const state = derive(tasks, records);

    expect(state.tasks.base!.supersededBy).toBe("base-next");
    expect(state.epics.auth).toEqual({
      tasks: ["base", "base-next"],
      done: true,
    });
    expect(undecidedParked(records, state)).toEqual([]);
    expect(stewardParks(tasks, state, new Set(), undefined)).toEqual([]);
  });

  it("keeps the epic open and offers both turns for a live park beside a retired one", () => {
    const tasks = [
      task("base", { epic: "auth" }),
      task("base-next", { base: "base", epic: "auth" }),
      task("live", { epic: "auth" }),
    ];
    const records = [park("base", 1), merge("base-next", 2), park("live", 3)];
    const state = derive(tasks, records);

    expect(state.epics.auth!.done).toBe(false);
    expect(undecidedParked(records, state)).toEqual(["live"]);
    expect(stewardParks(tasks, state, new Set(), undefined)).toEqual([
      { slug: "live", kind: "gates" },
    ]);
  });
});

describe("undecided parks are answered per slug", () => {
  it("leaves only the unrouted park undecided", () => {
    const parks = [park("a", 1), park("b", 2)];
    const state = derive([task("a"), task("b")], parks);
    const records = [...parks, stallRoutes(3, ["a"])];

    expect(undecidedParked(records, state)).toEqual(["b"]);
  });

  it("leaves a park undecided when its stall routing failed", () => {
    const parks = [park("a", 1)];
    const state = derive([task("a")], parks);
    const records = [...parks, stallRoutes(2, ["a"], false)];

    expect(undecidedParked(records, state)).toEqual(["a"]);
  });

  it("leaves a park undecided when it is parked again after being routed", () => {
    const parks = [park("a", 1), park("a", 3)];
    const state = derive([task("a")], parks);
    const records = [parks[0]!, stallRoutes(2, ["a"]), parks[1]!];

    expect(undecidedParked(records, state)).toEqual(["a"]);
  });

  it("leaves no park undecided when the routed park is not parked again", () => {
    const parks = [park("a", 1)];
    const state = derive([task("a")], parks);
    const records = [...parks, stallRoutes(2, ["a"])];

    expect(undecidedParked(records, state)).toEqual([]);
  });

  it("still leaves an iteration-1 park undecided when queried later", () => {
    const parks = [park("a", 1, 1)];
    const state = derive([task("a")], parks);

    expect(undecidedParked(parks, state)).toEqual(["a"]);
  });

  it("keeps an iteration-1 park answered by iteration-1 routes answered", () => {
    const parks = [park("a", 1, 1)];
    const state = derive([task("a")], parks);
    const records = [...parks, stallRoutes(2, ["a"], true, 1)];

    expect(undecidedParked(records, state)).toEqual([]);
  });

  it("offers the park and runs at iteration 2 despite an iteration-1 failed attempt", async () => {
    const parks = [park("a", 1, 1)];
    const state = derive([task("a")], parks);
    const records = [...parks, stallRoutes(2, ["a"], false, 1)];

    const needs = await stallStageNeeds(
      {} as KernelRuntime,
      state,
      records,
      [task("a")],
      2,
    );
    expect(needs).toEqual({ slugs: ["a"], run: true });
  });

  it("suppresses the retry after a same-iteration (2) failed attempt", async () => {
    const parks = [park("a", 1, 2)];
    const state = derive([task("a")], parks);
    const records = [...parks, stallRoutes(2, ["a"], false, 2)];

    const needs = await stallStageNeeds(
      {} as KernelRuntime,
      state,
      records,
      [task("a")],
      2,
    );
    expect(needs).toEqual({ slugs: ["a"], run: false });
  });

  it("re-offers a park unanswered at iteration end at the next iteration's wave end", async () => {
    const parks = [park("a", 1, 1)];
    const state = derive([task("a")], parks);

    const needs = await stallStageNeeds(
      {} as KernelRuntime,
      state,
      parks,
      [task("a")],
      2,
    );
    expect(needs).toEqual({ slugs: ["a"], run: true });
  });

  it("leaves a PM-rejected batch undecided and re-offers it next iteration", async () => {
    const parks = [park("a", 1, 1)];
    const state = derive([task("a")], parks);
    const records = [
      ...parks,
      pmSeenAmend(2, 1),
      pmValidateRejection(3, 1),
      stallRoutes(4, ["a"], false, 1),
    ];

    expect(undecidedParked(records, state)).toEqual(["a"]);

    const needs = await stallStageNeeds(
      {} as KernelRuntime,
      state,
      records,
      [task("a")],
      2,
    );
    expect(needs).toEqual({ slugs: ["a"], run: true });
  });

  it("re-offers a PM-rejected park on a same-iteration resume", async () => {
    const parks = [park("a", 1, 1)];
    const state = derive([task("a")], parks);
    const records = [
      ...parks,
      pmSeenAmend(2, 1),
      pmValidateRejection(3, 1),
      stallRoutes(4, ["a"], false, 1),
    ];

    const needs = await stallStageNeeds(
      {} as KernelRuntime,
      state,
      records,
      [task("a")],
      1,
      4,
    );
    expect(needs).toEqual({ slugs: ["a"], run: true });
  });

  it("still suppresses a failed attempt made during this launch", async () => {
    const parks = [park("a", 1, 1)];
    const state = derive([task("a")], parks);
    const records = [...parks, stallRoutes(2, ["a"], false, 1)];

    const needs = await stallStageNeeds(
      {} as KernelRuntime,
      state,
      records,
      [task("a")],
      1,
      1,
    );
    expect(needs).toEqual({ slugs: ["a"], run: false });
  });
});
