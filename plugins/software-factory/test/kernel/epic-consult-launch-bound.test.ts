/**
 * The launch's architect-iteration bound with parallel flows on:
 * `limits.iterations` counts top-architect passes only; a mid-iteration
 * parallel consult spends one unit of its epic's per-iteration bound
 * (`limits.epicConsults`) and none of the top bound; reporting names top
 * iterations and epic consults apart.
 */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runGoal } from "../../src/kernel/launch.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { testPriceSource } from "../helpers/price-source.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { ALPHA_PLAN, BETA_PLAN, GOAL_PLAN } from "./saga-helpers.js";
import { outcome } from "./test-env.js";

const FLAG_ON = { hierarchy: { depth: 2, allowParallelArchitectFlows: true } };
const URGENT_ALPHA =
  "---\nepic: alpha\nurgent: true\n---\nStop the alpha rollout and consult me.\n";

const isConsult = whenTurn({ step: "subarchitect" });

/** The record's sequence number, which orders turns within a launch. */
function recordSeq(req: Parameters<FakeHarness["turn"]>[0]): number {
  const record = fakeTurnIdentity(req).record;
  return Number(/^(\d+)/.exec(record)?.[1] ?? 0);
}

/** Drains alpha in the first iteration: its implement turn posts an urgent alpha steer. */
async function launchWith(iterations: number, epicConsults?: number) {
  const { repo, goal } = setupFlowRepo({
    process: FLAG_ON,
    ...(epicConsults === undefined ? {} : { limits: { epicConsults } }),
  });
  try {
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const goalDir = runtime.store.goalDir;
    fs.mkdirSync(path.join(goalDir, "epics"), { recursive: true });
    fs.writeFileSync(path.join(goalDir, "plan.md"), GOAL_PLAN, "utf8");
    fs.writeFileSync(path.join(goalDir, "epics/alpha.md"), ALPHA_PLAN, "utf8");
    fs.writeFileSync(path.join(goalDir, "epics/beta.md"), BETA_PLAN, "utf8");
    await writeTask(runtime, task("alpha.build", { epic: "alpha" }));
    await writeTask(runtime, task("alpha.later", { epic: "alpha" }));
    let posted = false;
    let planWrites = 0;
    const implement: FakeTurnHandler = async (req, ctx) => {
      const slug = fakeTurnIdentity(req).slug;
      if (slug === "alpha.build" && !posted) {
        posted = true;
        await postSteer(runtime.store, "s1", URGENT_ALPHA);
      }
      fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), `${slug}\n`, "utf8");
      ctx.writeOutcome(
        outcome({ ending: { ending: "integrate" }, summary: "implemented" }),
      );
      return fakeTurnResult(req);
    };
    harness.script(implement, {
      when: whenTurn({ step: "implement" }),
      fallback: true,
    });
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "approved",
            verdict: "approve",
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "review" }), fallback: true },
    );
    harness.script(
      (req, ctx) => {
        planWrites += 1;
        fs.appendFileSync(
          path.join(goalDir, "plan.md"),
          `\nNote ${planWrites}.\n`,
        );
        ctx.writeOutcome(
          outcome({ summary: "carry on", decision: "continue" }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "architect" }), fallback: true },
    );
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "plan progresses",
            planCheck: { verdict: "progress", evidence: [], followUps: [] },
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: PLAN_CHECK_STEP }), fallback: true },
    );
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({ summary: "alpha stands", decision: "done" }),
        );
        return fakeTurnResult(req);
      },
      { when: isConsult, fallback: true },
    );
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "nothing new" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "pm" }), fallback: true },
    );
    // Behind every script above, so the progress verdict wins over the neutral one.
    withKernelRoleFallbacks(harness);
    const result = await runGoal({
      repo: repo.dir,
      goal,
      iterations,
      harnesses: { fake: harness },
      baseGates: false,
      priceSource: testPriceSource(repo.dir),
    });
    // A wave-end consult starts only after dispatch's first task turn; the
    // boundary's own consults precede every task turn.
    const firstTask = harness.calls
      .filter((c) => fakeTurnIdentity(c).step === "implement")
      .reduce((min, c) => Math.min(min, recordSeq(c)), Infinity);
    return {
      result,
      consults: harness.calls.filter(
        (c) => isConsult(c) && recordSeq(c) > firstTask,
      ).length,
    };
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("iterations count top passes; epic consults have their own per-epic bound", () => {
  it("runs a mid-iteration consult at iterations: 1 and reports top iterations and epic consults separately", async () => {
    const { result, consults } = await launchWith(1);
    expect(consults).toBe(1);
    expect(result.iterations).toBe(1);
    expect(result.epicConsults).toBe(1);
  });

  it("starts no consult at a zero per-epic bound and still spends the one top iteration", async () => {
    const { result, consults } = await launchWith(1, 0);
    expect(consults).toBe(0);
    expect(result.iterations).toBe(1);
    expect(result.epicConsults).toBe(0);
  });

  it("does not spend a top pass on a consult: iterations: 2 runs two top iterations, one parallel consult per iteration", async () => {
    const { result } = await launchWith(2);
    expect(result.epicConsults).toBe(2);
    expect(result.iterations).toBe(2);
  });
});
