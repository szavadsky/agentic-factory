import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { postSteer, scanInbox } from "../../src/kernel/mailbox.js";
import { noBound } from "../helpers/consult-bound.js";
import { cleanupFlowRepo, whenTurn } from "./s2-helpers.js";
import {
  editPlan,
  inboxHas,
  outboxOf,
  stateOf,
  writeHold,
} from "./steer-helpers.js";
import {
  DEBOUNCE_SECONDS,
  liveRecorder,
  scriptConsultAnswers,
  scriptTask,
  setupScope,
  WATCH_TICK_MS,
} from "./steer-urgent-boundary-helpers.js";
import {
  jumpableClock,
  steerWatchObserver,
  waitPastDebounce,
} from "./steer-watch-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

describe("boundary steers held unprocessed until the next consult", () => {
  it("holds a steer saying 'wait for the boundary' unprocessed through dispatch and boundary PM", async () => {
    const live = liveRecorder();
    const watch = steerWatchObserver();
    const clock = jumpableClock();
    const waitPast = async (afterPost: number, label: string) =>
      waitPastDebounce(
        watch,
        afterPost,
        DEBOUNCE_SECONDS * 1000,
        clock.advanceTo,
        label,
      );
    const { repo, runtime, harness } = await setupScope({
      overall: 1,
      live: () => live.agents,
    });
    try {
      await postSteer(runtime.store, "s1", "Add edge X to alpha.");
      harness.script(
        async (req, ctx) => {
          await postSteer(
            runtime.store,
            "s-wait",
            "Wait for the boundary before re-planning beta.",
          );
          // Observe a watch tick strictly past debounce: a non-held steer would be injected.
          await waitPast(performance.now(), "s-wait");
          expect(live.injected).toEqual([]);
          fs.appendFileSync(
            path.join(runtime.store.tasksDir, "alpha.md"),
            "\nPM amended: edge X.\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              summary: "routed s1 only",
              steerRoutes: [{ steer: "s1", route: "task", answer: "edge X" }],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      scriptTask(harness, "alpha", async () => {
        await postSteer(
          runtime.store,
          "s-eval",
          "Evaluate at the next boundary: keep or drop beta.",
        );
        await waitPast(performance.now(), "s-eval");
      });
      scriptTask(harness, "beta");

      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        steerWatchTickMs: WATCH_TICK_MS,
        now: clock.now,
        onSteerWatchTick: watch.onTick,
      });

      expect(dispatched.reason).toBe("boundary");
      expect(live.injected).toEqual([]);
      expect((await stateOf(runtime)).tasks.alpha!.status).toBe("merged");
      expect((await stateOf(runtime)).tasks.beta!.status).toBe("merged");
      expect(inboxHas(runtime, "s-wait")).toBe(true);
      expect(inboxHas(runtime, "s-eval")).toBe(true);

      const records = await runtime.store.listRecords();
      expect(records.filter((r) => r.step === "pm")).toHaveLength(1);
      expect(records.filter((r) => r.step === "steer-routes")).toHaveLength(1);

      harness.script(
        (req, ctx) => {
          expect(promptWithFolder(req)).toContain(
            "s-wait (mailbox/inbox/s-wait.md)",
          );
          expect(promptWithFolder(req)).toContain(
            "s-eval (mailbox/inbox/s-eval.md)",
          );
          editPlan(runtime);
          ctx.writeOutcome(
            outcome({
              summary: "answered boundary steers",
              decision: "continue",
              steerAnswers: [
                { steer: "s-wait", answer: "beta stayed intact" },
                { steer: "s-eval", answer: "evaluated at boundary" },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "tasks unchanged" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );

      const boundary = await runBoundary(runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(outboxOf(runtime, "s-wait")).toContain("beta stayed intact");
      expect(outboxOf(runtime, "s-eval")).toContain("evaluated at boundary");
      expect(inboxHas(runtime, "s-wait")).toBe(false);
      expect(inboxHas(runtime, "s-eval")).toBe(false);
      // Neither boundary steer ever received a PM steer-route turn.
      const pmCalls = harness.calls.filter(
        (call) => fakeTurnIdentity(call).step === "pm",
      );
      expect(pmCalls).toHaveLength(2);
      for (const call of pmCalls) {
        expect(promptWithFolder(call)).not.toContain("s-wait");
        expect(promptWithFolder(call)).not.toContain("s-eval");
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("holds an at: boundary frontmatter steer unprocessed until the next consult", async () => {
    const { repo, runtime, harness } = await setupScope({ overall: 1 });
    try {
      scriptTask(harness, "alpha", async () => {
        await postSteer(
          runtime.store,
          "s-at",
          "---\nat: boundary\n---\nRe-plan integration module.",
        );
      });
      scriptTask(harness, "beta");

      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        steerWatchTickMs: WATCH_TICK_MS,
      });
      expect(dispatched.reason).toBe("boundary");
      expect(inboxHas(runtime, "s-at")).toBe(true);
      const pending = await scanInbox(runtime.store, { settleMs: 0 });
      expect(pending.map((s) => [s.id, s.at])).toEqual([["s-at", "boundary"]]);

      scriptConsultAnswers(
        harness,
        runtime,
        "s-at",
        "Re-plan integration module.",
        "replanned integration",
      );
      const boundary = await runBoundary(runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(outboxOf(runtime, "s-at")).toContain("replanned integration");
      expect(inboxHas(runtime, "s-at")).toBe(false);
      expect(
        (await runtime.store.listRecords()).filter(
          (r) => r.step === "steer-routes",
        ),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("still routes a task steer mentioning 'at the boundary' in technical prose", async () => {
    const { repo, runtime, harness } = await setupScope({ overall: 1 });
    try {
      scriptTask(harness, "alpha", async () => {
        await postSteer(
          runtime.store,
          "s-tech",
          "Validate inputs at the boundary in beta.",
        );
      });
      harness.script(
        (req, ctx) => {
          expect(promptWithFolder(req)).toContain(
            "Validate inputs at the boundary in beta.",
          );
          fs.appendFileSync(
            path.join(runtime.store.tasksDir, "beta.md"),
            "\nPM amended: boundary validation.\n",
            "utf8",
          );
          writeHold(runtime, "s-tech", []);
          ctx.writeOutcome(
            outcome({
              summary: "amended beta",
              steerRoutes: [
                { steer: "s-tech", route: "task", answer: "amended beta" },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      scriptTask(harness, "beta");

      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        steerWatchTickMs: WATCH_TICK_MS,
      });
      expect(dispatched.reason).toBe("boundary");
      expect(inboxHas(runtime, "s-tech")).toBe(false);
      expect(outboxOf(runtime, "s-tech")).toContain("amended beta");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
