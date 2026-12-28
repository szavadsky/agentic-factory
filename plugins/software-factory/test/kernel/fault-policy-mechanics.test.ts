import { describe, expect, it, spyOn } from "bun:test";
import { logger } from "../../src/core/logger.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { latchedLegAction } from "../../src/kernel/agent/chain-result.js";
import {
  clearEmptyDelivery,
  clearFaultTarget,
  faultRetryDelayMs,
  finishFaultConsult,
  isFaultDown,
  markFaultDown,
  recordEmptyDelivery,
  recordFault,
  resetFaultAfterFix,
  waitForFaultConsult,
} from "../../src/kernel/fault-policy.js";
import { tierKey } from "../../src/kernel/tier-latch.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

describe("fault policy mechanics", () => {
  it("retries twice with growing pauses from config, consults infra once on the third identical fault, then marks down with one message", async () => {
    const { repo, goal } = setupFlowRepo({
      limits: { infraRetrySeconds: 0.05 },
    });
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const faultA = {
        kind: "gate" as const,
        target: "unit",
        signature: "failed at /tmp/worktree-a/file.ts",
      };
      const faultB = {
        kind: "gate" as const,
        target: "unit",
        signature: "failed at /tmp/worktree-b/file.ts",
      };
      expect(recordFault(runtime, faultA)).toMatchObject({
        action: "retry",
        delayMs: 50,
        attempt: 1,
      });
      expect(recordFault(runtime, faultB)).toMatchObject({
        action: "retry",
        delayMs: 100,
        attempt: 2,
      });
      expect(faultRetryDelayMs(runtime, 2)).toBe(200);
      expect(recordFault(runtime, faultA)).toMatchObject({
        action: "consult-infra",
        attempt: 3,
      });
      // Concurrent faults arriving while the consult is in flight wait instead of marking down early.
      const waiter = waitForFaultConsult(runtime, "gate", "unit");
      expect(recordFault(runtime, faultA)).toMatchObject({
        action: "wait",
        attempt: 4,
      });
      expect(
        recordFault(runtime, {
          kind: "gate",
          target: "unit",
          signature: "different failure while consulting",
        }),
      ).toMatchObject({
        action: "wait",
        attempt: 4,
      });
      expect(isFaultDown(runtime, "gate", "unit")).toBe(false);
      expect(warn).not.toHaveBeenCalled();

      // clearFaultTarget must not drop an active consult streak and strand waiters.
      clearFaultTarget(runtime, "gate", "unit");
      expect(recordFault(runtime, faultB)).toMatchObject({
        action: "wait",
        attempt: 5,
      });

      // Ending the consult with no fix wakes waiters and lets the next fault mark down once.
      finishFaultConsult(runtime, "gate", "unit", "down");
      expect(await waiter).toBe("down");
      const firstDown = recordFault(runtime, faultA);
      expect(firstDown).toMatchObject({ action: "mark-down", notify: true });
      const secondDown = recordFault(runtime, faultB);
      expect(secondDown).toMatchObject({ action: "mark-down", notify: false });
      expect(isFaultDown(runtime, "gate", "unit")).toBe(true);
      expect(
        warn.mock.calls.filter(([msg]) => String(msg).includes("marked gate")),
      ).toHaveLength(1);

      resetFaultAfterFix(runtime, "gate", "unit");
      expect(isFaultDown(runtime, "gate", "unit")).toBe(false);
      expect(recordFault(runtime, faultA)).toMatchObject({
        action: "retry",
        attempt: 1,
      });
      expect(recordFault(runtime, faultA)).toMatchObject({
        action: "retry",
        attempt: 2,
      });
      expect(recordFault(runtime, faultA)).toMatchObject({
        action: "consult-infra",
        attempt: 3,
      });
      const cancelledWaiter = waitForFaultConsult(runtime, "gate", "unit");
      finishFaultConsult(runtime, "gate", "unit", "cancelled");
      expect(await cancelledWaiter).toBe("cancelled");
      expect(recordFault(runtime, faultA)).toMatchObject({
        action: "consult-infra",
        attempt: 3,
      });
      const fixedWaiter = waitForFaultConsult(runtime, "gate", "unit");
      resetFaultAfterFix(runtime, "gate", "unit");
      expect(await fixedWaiter).toBe("fixed");
      clearFaultTarget(runtime, "gate", "unit");
      expect(recordFault(runtime, faultA)).toMatchObject({
        action: "retry",
        attempt: 1,
      });
    } finally {
      warn.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("never calls a marked-down leg even when keeping a session or when it is the last tier", async () => {
    const { repo, goal } = setupFlowRepo({});
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const fake = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake });
      const leg0 = { harness: fake, model: { id: "m0" } };
      const leg1 = { harness: fake, model: { id: "m1" } };
      const sameHarnessSession = {
        harness: "fake",
        id: "s1",
        cwd: repo.dir,
        model: { id: "m0" },
        lastRequestStartedAt: new Date(0).toISOString(),
        retentionTier: "none" as const,
        compacted: false,
      };

      // Before marking down, live legs are called.
      expect(
        latchedLegAction(runtime, [leg0, leg1], 0, sameHarnessSession, false),
      ).toBe("call");
      expect(latchedLegAction(runtime, [leg0], 0, undefined, false)).toBe(
        "call",
      );

      markFaultDown(
        runtime,
        { kind: "turn", target: tierKey(leg0), signature: "empty-delivery" },
        "replaced",
      );

      // Marked-down leg0 with a next leg skips even when keeping a same-harness session.
      expect(
        latchedLegAction(runtime, [leg0, leg1], 0, sameHarnessSession, false),
      ).toBe("skip");
      // Marked-down sole/last leg parks regardless of session or previousRefused.
      expect(latchedLegAction(runtime, [leg0], 0, undefined, false)).toBe(
        "park",
      );
      expect(
        latchedLegAction(runtime, [leg0], 0, sameHarnessSession, false),
      ).toBe("park");
      expect(latchedLegAction(runtime, [leg1, leg0], 1, undefined, false)).toBe(
        "park",
      );
      expect(
        latchedLegAction(runtime, [leg1, leg0], 1, sameHarnessSession, true),
      ).toBe("park");
    } finally {
      warn.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("resets the empty-delivery streak when a leg delivers a valid outcome", async () => {
    const { repo, goal } = setupFlowRepo({});
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const fake = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake });
      const leg = { harness: fake, model: { id: "m1" } };
      expect(recordEmptyDelivery(runtime, leg, "a")).toMatchObject({
        count: 1,
        replaced: false,
      });
      expect(recordEmptyDelivery(runtime, leg, "b")).toMatchObject({
        count: 2,
        replaced: false,
      });
      clearEmptyDelivery(runtime, leg);
      expect(recordEmptyDelivery(runtime, leg, "c")).toMatchObject({
        count: 1,
        replaced: false,
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      cleanupFlowRepo(repo);
    }
  });
});
