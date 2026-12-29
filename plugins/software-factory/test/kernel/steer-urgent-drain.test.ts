import { describe, expect, it } from "bun:test";
import {
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { appendPark } from "../../src/kernel/record.js";
import { noBound } from "../helpers/consult-bound.js";
import { cause, causeText } from "./helpers.js";
import { cleanupFlowRepo, whenTurn } from "./s2-helpers.js";
import { inboxHas, outboxOf, stateOf } from "./steer-helpers.js";
import {
  deferred,
  liveRecorder,
  scriptConsultAnswers,
  scriptTask,
  scriptUrgentPm,
  setupScope,
  WATCH_TICK_MS,
} from "./steer-urgent-boundary-helpers.js";
import { steerWatchObserver } from "./steer-watch-helpers.js";
import { outcome } from "./test-env.js";

describe("urgent steers arriving mid-PM-turn", () => {
  it("starts the drain immediately without injecting into a live PM turn", async () => {
    const live = liveRecorder();
    const watch = steerWatchObserver();
    const { repo, runtime, harness } = await setupScope({
      live: () => live.agents,
    });
    try {
      const pmDone = deferred();
      await postSteer(runtime.store, "s1", "Add edge X to alpha.");
      scriptUrgentPm(harness, runtime, {
        text: "Stop the rollout and consult me.",
        waitForWatch: async () => {
          await watch.waitForTick(
            (t) => t.announcedIds.includes("s2"),
            "urgent steer watch announcement",
          );
        },
        afterWait: () => {
          expect(live.injected).toEqual([]);
        },
        done: pmDone.resolve,
      });
      scriptTask(harness, "alpha", async () => {
        await pmDone.promise;
      });

      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        steerWatchTickMs: WATCH_TICK_MS,
        onSteerWatchTick: watch.onTick,
      });

      expect(dispatched.reason).toBe("drained");
      expect(causeText(dispatched.cause)).toBe("steer: s2 marked urgent");
      expect(live.injected).toEqual([]);
      expect((await stateOf(runtime)).tasks.alpha!.status).toBe("merged");
      expect((await stateOf(runtime)).tasks.beta!.status).toBe("ready");
      expect(inboxHas(runtime, "s1")).toBe(false);
      expect(inboxHas(runtime, "s2")).toBe(true);

      scriptConsultAnswers(
        harness,
        runtime,
        "s2",
        "[urgent]: Stop the rollout and consult me.",
        "halted rollout",
      );
      const boundary = await runBoundary(runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(outboxOf(runtime, "s2")).toContain("halted rollout");
      expect(inboxHas(runtime, "s2")).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("drains before admitting ready tasks when an urgent steer drops at the end of a PM turn", async () => {
    const { repo, runtime, harness } = await setupScope({ overall: 1 });
    try {
      const pmDone = deferred();
      await postSteer(runtime.store, "s1", "Add edge X to alpha.");
      scriptUrgentPm(harness, runtime, {
        text: "Pause beta and consult.",
        done: pmDone.resolve,
      });
      scriptTask(harness, "alpha", async () => {
        await pmDone.promise;
      });

      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        steerWatchTickMs: WATCH_TICK_MS,
      });

      expect(dispatched.reason).toBe("drained");
      expect(causeText(dispatched.cause)).toBe("steer: s2 marked urgent");
      expect((await stateOf(runtime)).tasks.alpha!.status).toBe("merged");
      expect((await stateOf(runtime)).tasks.beta!.status).toBe("ready");
      expect(inboxHas(runtime, "s2")).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("drains when an urgent steer arrives during a wave-end stall PM turn without running plancheck", async () => {
    const { repo, runtime, harness } = await setupScope({ overall: 1 });
    try {
      await appendPark(
        runtime.store,
        { iteration: 1, slug: "alpha", round: 1, revision: 0 },
        cause("failed gate"),
      );
      scriptTask(harness, "beta");
      harness.script(
        async (req, ctx) => {
          await postSteer(
            runtime.store,
            "s-urg",
            "---\nurgent: true\n---\nStop before retrying alpha.",
          );
          ctx.writeOutcome(
            outcome({
              summary: "left alpha for architect",
              stallRoutes: [
                { slug: "alpha", action: "leave", reason: "needs architect" },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );

      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        steerWatchTickMs: WATCH_TICK_MS,
      });

      expect(dispatched.reason).toBe("drained");
      expect(causeText(dispatched.cause)).toBe("steer: s-urg marked urgent");
      expect((await stateOf(runtime)).tasks.beta!.status).toBe("merged");
      expect(inboxHas(runtime, "s-urg")).toBe(true);
      expect(
        harness.calls.filter((c) => fakeTurnIdentity(c).step === "plancheck"),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("drains when an urgent steer with boundary prose arrives during an implement turn", async () => {
    const watch = steerWatchObserver();
    const { repo, runtime, harness } = await setupScope({ overall: 1 });
    try {
      scriptTask(harness, "alpha", async () => {
        await postSteer(
          runtime.store,
          "s-both",
          "---\nurgent: true\n---\nWe will revisit this at the next boundary.",
        );
        await watch.waitForTick(
          (t) => t.announcedIds.includes("s-both"),
          "urgent boundary steer watch announcement",
        );
      });
      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        steerWatchTickMs: WATCH_TICK_MS,
        onSteerWatchTick: watch.onTick,
      });

      expect(dispatched.reason).toBe("drained");
      expect(causeText(dispatched.cause)).toBe("steer: s-both marked urgent");
      expect((await stateOf(runtime)).tasks.beta!.status).toBe("ready");
      expect(inboxHas(runtime, "s-both")).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
