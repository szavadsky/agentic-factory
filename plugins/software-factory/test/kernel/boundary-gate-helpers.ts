import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import {
  type BoundaryOptions,
  type BoundaryResult,
  runBoundary,
} from "../../src/kernel/boundary.js";
import { TECH_LEAD_STEP } from "../../src/kernel/plan-check.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { PLAN_CHECK_ROUTES_STEP } from "../../src/kernel/steps.js";
import type { KernelRuntime, TaskFile } from "../../src/kernel/types.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import { DEFAULT_ALIASES, whenTurn, writeTask } from "./s2-helpers.js";
import { makeTestEnv, outcome } from "./test-env.js";

const PLAN = `# Plan

## Wave

- alpha — Alpha.
- beta — Beta.
`;

function cleanTechLead(): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "plan stands",
        planCheck: {
          verdict: "progress",
          evidence: [],
          followUps: [],
          concerns: [],
        },
      }),
    );
    return fakeTurnResult(req);
  };
}

export function scriptCleanTechLead(harness: FakeHarness): void {
  harness.script(cleanTechLead(), {
    when: whenTurn({ step: TECH_LEAD_STEP }),
  });
}

/**
 * Scripts a valid architecture flow consult. The default `done` decision ends
 * the flow after the architect turn, so a gate test spends one consult turn;
 * `continue` edits the plan and follows through plan review and the PM.
 */
export function scriptConsult(
  harness: FakeHarness,
  goalDir: string,
  opts: {
    onConsult?: () => void;
    answerSteer?: string;
    decision?: "done" | "continue";
  } = {},
): void {
  const decision = opts.decision ?? "done";
  harness.script(
    (req, ctx) => {
      opts.onConsult?.();
      if (decision === "continue") {
        fs.appendFileSync(
          path.join(goalDir, "plan.md"),
          "\n## ruling\n",
          "utf8",
        );
      }
      ctx.writeOutcome(
        outcome({
          summary: "ruled",
          decision,
          forward: opts.answerSteer ? [`steer ${opts.answerSteer}: ruled`] : [],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }), fallback: true },
  );
  if (decision === "continue") {
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "tasks unchanged" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "pm" }), fallback: true },
    );
  }
}

export interface Fixture {
  repo: ReturnType<typeof createTmpRepo>;
  harness: FakeHarness;
  runtime: KernelRuntime;
}

/**
 * A lightweight goal runtime over a copied template repo: no worktree
 * preparation, just the store, configs and the fake harness boundary uses.
 */
export async function boundaryFixture(opts: {
  tasks: TaskFile[];
  plan?: string | false;
  planCheckRounds?: number;
  check?: (harness: FakeHarness, runtime: KernelRuntime) => void;
  prepare?: (runtime: KernelRuntime, harness: FakeHarness) => Promise<void>;
}): Promise<Fixture> {
  const repo = createTmpRepo();
  const harness = withKernelRoleFallbacks(new FakeHarness({ id: "fake" }));
  const runtime = makeTestEnv(repo.dir, {
    fake: harness,
    aliases: DEFAULT_ALIASES,
  });
  runtime.paths.integrationBranch = "main";
  if (opts.planCheckRounds !== undefined) {
    runtime.limits.planCheckRounds = opts.planCheckRounds;
    runtime.configs.run.limits.planCheckRounds = opts.planCheckRounds;
  }
  await runtime.store.ensureLayout();
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "intent.md"),
    "# Goal\n\nTest goal.\n",
    "utf8",
  );
  if (opts.plan !== false) {
    fs.writeFileSync(
      path.join(runtime.store.goalDir, "plan.md"),
      opts.plan ?? PLAN,
      "utf8",
    );
  }
  for (const file of opts.tasks) await writeTask(runtime, file);
  if (opts.check) opts.check(harness, runtime);
  else scriptCleanTechLead(harness);
  await opts.prepare?.(runtime, harness);
  return { repo, harness, runtime };
}

export function architectCalled(harness: FakeHarness): boolean {
  return harness.calls.some(
    (call) => fakeTurnIdentity(call).step === "architect",
  );
}

export function planCheckCalls(fx: Fixture): number {
  return fx.harness.calls.filter(
    (call) => fakeTurnIdentity(call).step === TECH_LEAD_STEP,
  ).length;
}

export async function expectConsult(
  fx: Fixture,
  opts: Partial<BoundaryOptions> = {},
): Promise<{ boundary: BoundaryResult; consulted: boolean }> {
  let consulted = false;
  scriptConsult(fx.harness, fx.runtime.store.goalDir, {
    onConsult: () => {
      consulted = true;
    },
  });
  const boundary = await runBoundary(fx.runtime, {
    relaunch: false,
    ...opts,
  });
  expect(boundary.stop).toBeUndefined();
  expect(consulted).toBe(true);
  expect(architectCalled(fx.harness)).toBe(true);
  return { boundary, consulted };
}

/** One wave-end plan-check round that sent work back, already spent in iteration 1. */
export async function seedWaveEndSpentRound(
  runtime: KernelRuntime,
  slug = "alpha",
): Promise<void> {
  await runtime.store.appendRecord(
    {
      iteration: 1,
      step: TECH_LEAD_STEP,
      round: 1,
      actor: "agent",
      planCheckOrigin: "wave-end",
    },
    {
      ok: true,
      outcome: outcome({
        summary: "sent a follow-up back",
        planCheck: {
          verdict: "progress",
          evidence: [],
          followUps: [{ kind: "amend", slug, reason: "the brief is stale" }],
          concerns: [],
        },
      }),
    },
  );
  await runtime.store.appendRecord(
    scriptMeta(1, PLAN_CHECK_ROUTES_STEP, { round: 1 }),
    {
      ok: true,
      outcome: outcome({
        summary: `continued ${slug}`,
        planCheckRoutes: [{ slug, action: "continue", reason: "fix it" }],
      }),
    },
  );
}
