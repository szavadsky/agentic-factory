import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnIdentity } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { DEFAULT_FLOWS } from "../../src/kernel/derive-task.js";
import { runFront } from "../../src/kernel/front.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { next } from "../../src/kernel/next.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import {
  architectCalled,
  boundaryFixture,
  scriptConsult,
} from "./boundary-gate-helpers.js";
import { deriveState, task } from "./helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";
import { writeHold } from "./steer-helpers.js";

function registerSeamTests(): void {
  it("front/boundary seam: ready work stays dispatchable with no architect consult when the checker continues nothing", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["alpha"] })],
    });
    try {
      const before = await deriveState(fx.runtime);
      const front = await runFront(fx.runtime, { iteration: 1, state: before });
      expect(front.action).toBe("boundary");

      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
      });
      const boundary = await runBoundary(fx.runtime, {
        relaunch: false,
        iteration: 1,
      });
      expect(boundary.decision).toBe("continue");
      expect(consulted).toBe(false);
      expect(architectCalled(fx.harness)).toBe(false);
      expect(
        fx.harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === PLAN_CHECK_STEP,
        ),
      ).toHaveLength(1);

      const after = await deriveState(fx.runtime);
      expect(after.tasks.alpha?.status).toBe("ready");
      expect(after.tasks.beta?.status).toBe("pending");
      const actions = next(
        after,
        { ...fx.runtime.limits, flows: DEFAULT_FLOWS },
        new Set(),
      );
      expect(actions).toContainEqual({
        kind: "step",
        slug: "alpha",
        step: "implement",
        round: 1,
      });
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("front/boundary seam: a pending boundary steer brings the consult before any dispatch", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["alpha"] })],
      prepare: async (runtime) => {
        await postSteer(
          runtime.store,
          "s1",
          "---\nat: boundary\n---\nHold the wave and rule.\n",
        );
        writeHold(runtime, "s1", ["alpha", "beta"]);
      },
    });
    try {
      const before = await deriveState(fx.runtime);
      const front = await runFront(fx.runtime, { iteration: 1, state: before });
      expect(front.action).toBe("boundary");

      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
        answerSteer: "s1",
        decision: "continue",
      });
      const boundary = await runBoundary(fx.runtime, {
        relaunch: false,
        iteration: 1,
      });
      expect(boundary.stop).toBeUndefined();
      expect(consulted).toBe(true);
      expect(architectCalled(fx.harness)).toBe(true);
      expect(
        fx.harness.calls.some(
          (call) => fakeTurnIdentity(call).step === "implement",
        ),
      ).toBe(false);
      expect(
        fs.readFileSync(
          path.join(fx.runtime.store.goalDir, "mailbox/outbox/steer-s1.md"),
          "utf8",
        ),
      ).toContain("ruled");

      const after = await deriveState(fx.runtime);
      const actions = next(
        after,
        { ...fx.runtime.limits, flows: DEFAULT_FLOWS },
        new Set(),
      );
      expect(actions).toContainEqual({
        kind: "step",
        slug: "alpha",
        step: "implement",
        round: 1,
      });
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);
}

describe("boundary consult gate at the front/boundary seam", () => {
  registerSeamTests();
});
