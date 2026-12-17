import { describe, expect, it } from "bun:test";
import { derive } from "../../src/kernel/derive.js";
import { next } from "../../src/kernel/next.js";
import type { Limits, StepRecord } from "../../src/kernel/types.js";
import { task } from "./helpers.js";
import {
  cancelTask,
  implement,
  mergedTask,
  parkTask,
} from "./derive-builders.js";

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

describe("next — continuation base guard", () => {
  it("does not dispatch a `base:` task before its base task is parked", () => {
    const tasks = [task("alpha"), task("beta", { base: "alpha" })];
    const state = deriveFlow(tasks, []);
    expect(state.tasks.alpha!.status).toBe("ready");
    expect(next(state, limits, new Set())).toEqual([
      { kind: "step", slug: "alpha", step: "implement", round: 1 },
    ]);

    const parked = deriveFlow(tasks, [parkTask("alpha", 1)]);
    expect(parked.tasks.alpha!.status).toBe("parked");
    expect(next(parked, limits, new Set())).toEqual([
      { kind: "step", slug: "beta", step: "implement", round: 1 },
    ]);
  });

  it("refuses a continuation whose base is missing, cancelled or landed while independent ready work proceeds", () => {
    const gamma = {
      kind: "step",
      slug: "gamma",
      step: "implement",
      round: 1,
    } as const;

    const missing = deriveFlow(
      [task("beta", { base: "gone" }), task("gamma")],
      [],
    );
    expect(next(missing, limits, new Set())).toEqual([gamma]);

    const cancelled = deriveFlow(
      [task("alpha"), task("beta", { base: "alpha" }), task("gamma")],
      [cancelTask("alpha", 1)],
    );
    expect(cancelled.tasks.alpha!.status).toBe("cancelled");
    expect(next(cancelled, limits, new Set())).toEqual([gamma]);

    const landed = deriveFlow(
      [task("alpha"), task("beta", { base: "alpha" }), task("gamma")],
      mergedTask("alpha", 1),
    );
    expect(landed.tasks.alpha!.status).toBe("merged");
    expect(next(landed, limits, new Set())).toEqual([gamma]);
  });

  it("refuses a started continuation on resume while its base is not parked", () => {
    const state = deriveFlow(
      [task("alpha"), task("beta", { base: "alpha" })],
      [implement(1, 1, { slug: "beta" })],
    );
    expect(state.tasks.beta!.started).toBe(true);
    expect(state.tasks.alpha!.status).toBe("ready");
    expect(next(state, limits, new Set())).toEqual([
      { kind: "step", slug: "alpha", step: "implement", round: 1 },
    ]);
  });
});
