/**
 * Epic drain from an urgent steer: with `allowParallelArchitectFlows` on, an
 * epic-attributed urgent steer drains that epic alone while another epic
 * finishes, and a goal-wide steer still drains the goal.
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { postSteer, scanInbox } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  FLAG_OFF,
  FLAG_ON,
  URGENT_ALPHA,
  URGENT_BETA,
  URGENT_GOAL,
  cleanChecker,
  sagaGoal,
} from "./epic-drain-helpers.js";
import { causeText, noBound, task } from "./helpers.js";
import { cleanupFlowRepo, outcome, whenTurn, writeTask } from "./s2-helpers.js";

/** An implement turn that drops `steers` (id, text) in the inbox before it works. */
function droppingImplementer(
  runtime: KernelRuntime,
  slug: string,
  steers: ReadonlyArray<readonly [string, string]>,
): FakeTurnHandler {
  return async (req, ctx) => {
    for (const [id, text] of steers) await postSteer(runtime.store, id, text);
    fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), `${slug}\n`, "utf8");
    ctx.writeOutcome(outcome({ summary: `${slug} implemented` }));
    return fakeTurnResult(req);
  };
}

/** A task turn that writes its file and approves; the fallback for unnamed tasks. */
function workingImplementer(): FakeTurnHandler {
  return async (req, ctx) => {
    const slug = fakeTurnIdentity(req).slug;
    if (slug === undefined) throw new Error("implement turn names no slug");
    fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), `${slug}\n`, "utf8");
    ctx.writeOutcome(outcome({ summary: "implemented" }));
    return fakeTurnResult(req);
  };
}

function approver(): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "approved", verdict: "approve" }));
    return fakeTurnResult(req);
  };
}

/** The state after a dispatch, from the files on disk. */
async function dispatchedState(runtime: KernelRuntime) {
  return derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
}

async function urgentEpicSteer(
  process: Record<string, unknown>,
  steers: ReadonlyArray<readonly [string, string]> = [["s1", URGENT_ALPHA]],
) {
  const ctx = await sagaGoal(process);
  try {
    await writeTask(ctx.runtime, task("alpha.build", { epic: "alpha" }));
    await writeTask(ctx.runtime, task("alpha.later", { epic: "alpha" }));
    await writeTask(ctx.runtime, task("beta.build", { epic: "beta" }));
    ctx.harness.script(
      droppingImplementer(ctx.runtime, "alpha.build", steers),
      { when: whenTurn({ slug: "alpha.build", step: "implement" }) },
    );
    ctx.harness.script(workingImplementer(), {
      when: whenTurn({ step: "implement" }),
      fallback: true,
    });
    ctx.harness.script(approver(), {
      when: whenTurn({ step: "review" }),
      fallback: true,
    });
    ctx.harness.script(cleanChecker(), {
      when: whenTurn({ step: PLAN_CHECK_STEP }),
      fallback: true,
    });
    return {
      ctx,
      dispatched: await runDispatch(ctx.runtime, { ...noBound, iteration: 1 }),
    };
  } catch (err) {
    cleanupFlowRepo(ctx.repo);
    throw err;
  }
}

describe("epic drain from an urgent steer", () => {
  it("drains only the steered epic when the flag is on, so another epic finishes", async () => {
    const { ctx, dispatched } = await urgentEpicSteer(FLAG_ON);
    try {
      expect(dispatched.reason).toBe("boundary");
      expect(dispatched.cause).toBeUndefined();
      const state = await dispatchedState(ctx.runtime);
      expect(state.tasks["alpha.build"]!.status).toBe("merged");
      expect(state.tasks["beta.build"]!.status).toBe("merged");
      expect(state.tasks["alpha.later"]!.status).toBe("ready");
      // Urgency stays the owner's exception: the steer pends for the consult.
      const pending = await scanInbox(ctx.runtime.store, { settleMs: 0 });
      expect(pending.map((steer) => [steer.id, steer.epic])).toEqual([
        ["s1", "alpha"],
      ]);
      expect(
        (await ctx.runtime.store.listRecords()).filter(
          (record) => record.step === "pm",
        ),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("keeps the goal drain for the same steer when the flag is off", async () => {
    const { ctx, dispatched } = await urgentEpicSteer(FLAG_OFF);
    try {
      expect(dispatched.reason).toBe("drained");
      expect(causeText(dispatched.cause!)).toBe("steer: s1 marked urgent");
      const state = await dispatchedState(ctx.runtime);
      expect(state.tasks["alpha.build"]!.status).toBe("merged");
      expect(state.tasks["beta.build"]!.status).toBe("ready");
      expect(state.tasks["alpha.later"]!.status).toBe("ready");
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("drains each epic whose urgent steer is in the same batch, and not the goal", async () => {
    const { ctx, dispatched } = await urgentEpicSteer(FLAG_ON, [
      ["s1", URGENT_ALPHA],
      ["s3", URGENT_BETA],
    ]);
    try {
      expect(dispatched.reason).toBe("boundary");
      expect(dispatched.cause).toBeUndefined();
      expect(
        dispatched.drainedEpics?.map(({ epic, cause }) => [
          epic,
          causeText(cause),
        ]),
      ).toEqual([
        ["alpha", "steer: s1 marked urgent"],
        ["beta", "steer: s3 marked urgent"],
      ]);
      const state = await dispatchedState(ctx.runtime);
      expect(state.tasks["alpha.later"]!.status).toBe("ready");
      expect(state.tasks["beta.build"]!.status).toBe("ready");
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("keeps the goal drain when a goal-wide urgent steer follows an epic one in the same batch", async () => {
    const { ctx, dispatched } = await urgentEpicSteer(FLAG_ON, [
      ["s1", URGENT_ALPHA],
      ["s2", URGENT_GOAL],
    ]);
    try {
      expect(dispatched.reason).toBe("drained");
      expect(causeText(dispatched.cause!)).toBe("steer: s2 marked urgent");
      const state = await dispatchedState(ctx.runtime);
      expect(state.tasks["beta.build"]!.status).toBe("ready");
      expect(state.tasks["alpha.later"]!.status).toBe("ready");
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);
});
