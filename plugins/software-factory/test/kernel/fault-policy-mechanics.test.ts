import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import yaml from "yaml";
import { logger } from "../../src/core/logger.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { latchedLegAction } from "../../src/kernel/agent/chain-result.js";
import {
  clearEmptyDelivery,
  clearFaultTarget,
  faultRetryDelayMs,
  finishFaultConsult,
  isFaultDown,
  markEmptyDeliveryLegDown,
  markFaultDown,
  probeFaultTarget,
  recordEmptyDelivery,
  recordFault,
  resetFaultAfterFix,
  waitForFaultConsult,
} from "../../src/kernel/fault-policy.js";
import { infraPath } from "../../src/kernel/infra.js";
import { retryPreflightAuthProbes } from "../../src/kernel/preflight-fault-retry.js";
import { tierFailed, tierKey } from "../../src/kernel/tier-latch.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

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
      expect(recordEmptyDelivery(runtime, leg, "a")).toBe(1);
      expect(recordEmptyDelivery(runtime, leg, "a")).toBe(1);
      expect(recordEmptyDelivery(runtime, leg, "b")).toBe(2);
      clearEmptyDelivery(runtime, leg);
      expect(recordEmptyDelivery(runtime, leg, "c")).toBe(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("separates empty-delivery counting from replacing and marking down", async () => {
    const { repo, goal } = setupFlowRepo({});
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const fake = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake });
      const last = { harness: fake, model: { id: "last" } };
      const first = { harness: fake, model: { id: "first" } };

      expect(recordEmptyDelivery(runtime, last, "a")).toBe(1);
      expect(recordEmptyDelivery(runtime, last, "b")).toBe(2);
      expect(markEmptyDeliveryLegDown(runtime, last, 2, false)).toEqual({
        count: 2,
        replaced: false,
        notified: false,
      });
      expect(recordEmptyDelivery(runtime, last, "c")).toBe(3);
      // Counting alone never latches, marks down, or warns.
      expect(tierFailed(runtime, last)).toBe(false);
      expect(isFaultDown(runtime, "turn", tierKey(last))).toBe(false);
      expect(warn).not.toHaveBeenCalled();

      // Marking down with no next leg does not latch or claim replacement.
      expect(markEmptyDeliveryLegDown(runtime, last, 3, false)).toEqual({
        count: 3,
        replaced: false,
        notified: true,
      });
      expect(tierFailed(runtime, last)).toBe(false);
      expect(isFaultDown(runtime, "turn", tierKey(last))).toBe(true);
      const lastMsg = String(warn.mock.calls.at(-1)?.[0] ?? "");
      expect(lastMsg).toContain("no next leg");
      expect(lastMsg).not.toContain("replaced by next leg");

      // Marking down with a next leg both latches and reports replacement.
      expect(markEmptyDeliveryLegDown(runtime, first, 3, true)).toEqual({
        count: 3,
        replaced: true,
        notified: true,
      });
      expect(tierFailed(runtime, first)).toBe(true);
      expect(isFaultDown(runtime, "turn", tierKey(first))).toBe(true);
      expect(String(warn.mock.calls.at(-1)?.[0] ?? "")).toContain(
        "replaced by next leg",
      );
    } finally {
      warn.mockRestore();
      cleanupFlowRepo(repo);
    }
  });
});

describe("preflight auth probe fault policy", () => {
  it("retries transient preflight auth faults and clears the streak when a retry succeeds", async () => {
    const { repo, goal } = setupFlowRepo({
      limits: { infraRetrySeconds: 0.02 },
    });
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      let authCalls = 0;
      const fake = new FakeHarness({
        id: "fake",
        auth: () => {
          authCalls += 1;
          return authCalls < 2
            ? {
                ok: false,
                details: "temporary gateway error",
                fault: "transient",
              }
            : { ok: true };
        },
      });
      const runtime = await makeRuntime(repo, goal, { fake });
      const sleeps: number[] = [];
      runtime.sleep = async (ms) => {
        sleeps.push(ms);
      };
      const warning = {
        alias: "implementer",
        leg: "aliases.implementer",
        primary: true,
        message:
          'auth probe failed for model "fake-impl" on harness "fake": temporary gateway error',
        fault: "transient" as const,
        harness: "fake",
        model: "fake-impl",
      };
      await retryPreflightAuthProbes(runtime, [warning, warning]);
      expect(authCalls).toBe(2);
      expect(sleeps).toEqual([20, 40]);
      expect(
        isFaultDown(runtime, "probe", probeFaultTarget("fake", "fake-impl")),
      ).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("consults infra once after three identical transient probe faults and skips the marked-down leg", async () => {
    const { repo, goalDir, goal } = setupFlowRepo({
      limits: { infraRetrySeconds: 0.01 },
    });
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      let authCalls = 0;
      let infraCalls = 0;
      const fake = new FakeHarness({
        id: "fake",
        auth: () => {
          authCalls += 1;
          return {
            ok: false,
            details: "upstream auth outage",
            fault: "transient",
          };
        },
      });
      fake.script(
        (req, ctx) => {
          infraCalls += 1;
          fs.writeFileSync(
            infraPath(goalDir),
            yaml.stringify({
              gates: [],
              incident: { verdict: "infra", handling: "escalate" },
            }),
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: "auth outage unfixed" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "infra" }), fallback: true },
      );
      const runtime = await makeRuntime(repo, goal, { fake });
      const sleeps: number[] = [];
      runtime.sleep = async (ms) => {
        sleeps.push(ms);
      };
      await retryPreflightAuthProbes(runtime, [
        {
          alias: "implementer",
          leg: "aliases.implementer",
          primary: true,
          message:
            'auth probe failed for model "fake-impl" on harness "fake": upstream auth outage',
          fault: "transient",
          harness: "fake",
          model: "fake-impl",
        },
        {
          alias: "reviewer",
          leg: "aliases.reviewer",
          primary: true,
          message: "missing credential",
          fault: "config",
          harness: "fake",
          model: "fake-review",
        },
      ]);
      expect(authCalls).toBe(2);
      expect(infraCalls).toBe(1);
      expect(sleeps).toEqual([10, 20]);
      expect(
        isFaultDown(runtime, "probe", probeFaultTarget("fake", "fake-impl")),
      ).toBe(true);
      expect(
        isFaultDown(runtime, "probe", probeFaultTarget("fake", "fake-review")),
      ).toBe(false);
      expect(
        warn.mock.calls.filter(([msg]) => String(msg).includes("marked probe")),
      ).toHaveLength(1);
      const leg0 = { harness: fake, model: { id: "fake-impl" } };
      const leg1 = { harness: fake, model: { id: "fake-backup" } };
      expect(latchedLegAction(runtime, [leg0, leg1], 0, undefined, false)).toBe(
        "skip",
      );
      expect(latchedLegAction(runtime, [leg0], 0, undefined, false)).toBe(
        "park",
      );
    } finally {
      warn.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("stops retrying transient preflight probes when the launch infra-wait limit is reached", async () => {
    const { repo, goal } = setupFlowRepo({
      limits: { infraRetrySeconds: 1, infraWaitSeconds: 1.5 },
    });
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      let authCalls = 0;
      const fake = new FakeHarness({
        id: "fake",
        auth: () => {
          authCalls += 1;
          return { ok: false, details: "still down", fault: "transient" };
        },
      });
      const runtime = await makeRuntime(repo, goal, { fake });
      const sleeps: number[] = [];
      runtime.sleep = async (ms) => {
        sleeps.push(ms);
      };
      await retryPreflightAuthProbes(runtime, [
        {
          alias: "implementer",
          leg: "aliases.implementer",
          primary: true,
          message:
            'auth probe failed for model "fake-impl" on harness "fake": still down',
          fault: "transient",
          harness: "fake",
          model: "fake-impl",
        },
      ]);
      expect(authCalls).toBe(1);
      expect(sleeps).toEqual([1_000, 500]);
      expect(
        warn.mock.calls.some(([msg]) =>
          String(msg).includes("launch infra-wait limit 1.5s reached"),
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
      cleanupFlowRepo(repo);
    }
  });
});
