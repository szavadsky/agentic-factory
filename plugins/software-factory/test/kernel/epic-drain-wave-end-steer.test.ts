/**
 * Epic drain from an urgent steer that lands during a wave-end turn: the scan
 * after the wave routes each attributed steer to its epic, and a goal-wide
 * steer still drains the goal.
 */
import { describe, expect, it } from "bun:test";
import {
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { makeCause } from "../../src/kernel/cause.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import {
  applyUrgentDrain,
  urgentSteers,
} from "../../src/kernel/dispatch-urgent.js";
import { postSteer, scanInbox } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { appendPark } from "../../src/kernel/record.js";
import {
  alphaCheck,
  cleanChecker,
  dispatchState,
  FLAG_ON,
  sagaGoal,
  URGENT_ALPHA,
  URGENT_BETA,
  URGENT_GOAL,
} from "./epic-drain-helpers.js";
import { causeText, noBound, task } from "./helpers.js";
import { cleanupFlowRepo, whenTurn, writeTask } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

/** The goal checker reads every plan; an epic checker reads only its own. */
function goalCheck(req: Parameters<FakeTurnHandler>[0]): boolean {
  return (
    whenTurn({ step: PLAN_CHECK_STEP })(req) &&
    req.prompt.includes("epics/alpha.md") &&
    req.prompt.includes("plan.md")
  );
}

/**
 * A parked alpha task ends the wave at the goal checker, which lands `steers`
 * (id, text) in the inbox after the poll that would have found them.
 */
async function waveEndSteers(steers: ReadonlyArray<readonly [string, string]>) {
  const ctx = await sagaGoal(FLAG_ON);
  await writeTask(ctx.runtime, task("alpha.build", { epic: "alpha" }));
  await appendPark(
    ctx.runtime.store,
    { iteration: 1, slug: "alpha.build", round: 1, revision: 0 },
    makeCause("failed", "parked for the test"),
  );
  ctx.harness.script(
    async (req, turned) => {
      for (const [id, text] of steers)
        await postSteer(ctx.runtime.store, id, text);
      turned.writeOutcome(
        outcome({
          summary: "plan stands",
          planCheck: { verdict: "architect", evidence: [], followUps: [] },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: goalCheck },
  );
  ctx.harness.script(cleanChecker(), { when: alphaCheck });
  ctx.harness.script(
    (req, turned) => {
      turned.writeOutcome(
        outcome({
          summary: "left the park",
          stallRoutes: [
            {
              slug: "alpha.build",
              action: "leave",
              reason: "parked for the test",
            },
          ],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }), fallback: true },
  );
  return {
    ctx,
    dispatched: await runDispatch(ctx.runtime, { ...noBound, iteration: 2 }),
  };
}

describe("epic drain from a wave-end steer", () => {
  it.skipIf(process.platform === "win32")(
    "routes an epic urgent steer that lands during a wave-end turn to that epic alone",
    async () => {
      const { ctx, dispatched } = await waveEndSteers([["s1", URGENT_ALPHA]]);
      try {
        expect(dispatched.reason).toBe("boundary");
        expect(dispatched.cause).toBeUndefined();
        const pending = await scanInbox(ctx.runtime.store, { settleMs: 0 });
        expect(pending.map((steer) => [steer.id, steer.epic])).toEqual([
          ["s1", "alpha"],
        ]);
      } finally {
        cleanupFlowRepo(ctx.repo);
      }
    },
    60_000,
  );

  it("sets one drain per attributed urgent steer from a scan, so the wave-end scan drains every epic", async () => {
    const ctx = await sagaGoal(FLAG_ON);
    try {
      await postSteer(ctx.runtime.store, "s1", URGENT_ALPHA);
      await postSteer(ctx.runtime.store, "s3", URGENT_BETA);
      const state = dispatchState(ctx.runtime);
      const urgent = urgentSteers(
        ctx.runtime,
        await scanInbox(ctx.runtime.store, { settleMs: 0 }),
        state.boundarySteers,
      );
      applyUrgentDrain(state, urgent!);

      expect([...state.epicDrains.keys()]).toEqual(["alpha", "beta"]);
      expect(causeText(state.epicDrains.get("beta")!)).toBe(
        "steer: s3 marked urgent",
      );
      expect(state.drain).toBeUndefined();
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("does not re-drain an epic on a held steer at the wave-end scan", async () => {
    const ctx = await sagaGoal(FLAG_ON);
    try {
      await postSteer(ctx.runtime.store, "s1", URGENT_ALPHA);
      const state = dispatchState(ctx.runtime);
      state.boundarySteers.add("s1");

      expect(
        urgentSteers(
          ctx.runtime,
          await scanInbox(ctx.runtime.store, { settleMs: 0 }),
          state.boundarySteers,
        ),
      ).toBeUndefined();
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "keeps the goal drain when a wave-end scan finds a goal-wide urgent steer after an epic one",
    async () => {
      const { ctx, dispatched } = await waveEndSteers([
        ["s1", URGENT_ALPHA],
        ["s2", URGENT_GOAL],
      ]);
      try {
        expect(dispatched.reason).toBe("drained");
        expect(causeText(dispatched.cause!)).toBe("steer: s2 marked urgent");
      } finally {
        cleanupFlowRepo(ctx.repo);
      }
    },
    60_000,
  );
});
