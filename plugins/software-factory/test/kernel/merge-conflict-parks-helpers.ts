import fs from "node:fs";
import path from "node:path";
import {
  type FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { noBound } from "../helpers/consult-bound.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { task } from "./helpers.js";
import { landIntegrationChange } from "./merge-conflict-steward-helpers.js";
import {
  makeRuntime,
  runTaskSteps,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const GATED_POOL = "gated-pool";

/**
 * The flow's single conflict resolve turn runs on its own alias, as a repo may
 * configure. The test drains that alias's pool, so the wave cannot run the
 * turn and the conflict is left to the wave-end steward.
 */
const gatedResolveFlow = {
  flows: {
    "implement-review": {
      steps: [
        {
          id: "implement",
          prompt: "implementer",
          schema: "implement",
          alias: "implementer",
        },
        { id: "qa", prompt: "qa", alias: "qa", qa: true },
        { id: "review", prompt: "reviewer", alias: "reviewer", review: true },
        { id: "resolve", prompt: "steward", alias: "gated-resolve" },
      ],
    },
  },
};

const aliases = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  qa: { harness: "fake", model: "fake-qa" },
  steward: { harness: "fake", model: "fake-steward" },
  "gated-resolve": {
    harness: "fake",
    model: "fake-gated-resolve",
    subscription: GATED_POOL,
  },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

export function gatedRepo(
  limits: Record<string, unknown> = {},
  semaphores?: { name: string; max: number }[],
) {
  return setupFlowRepo({
    aliases,
    process: gatedResolveFlow,
    limits,
    ...(semaphores ? { semaphores } : {}),
  });
}

export function scriptImplement(
  harness: FakeHarness,
  slug: string,
  file: string,
  text: string,
): void {
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, file), `${text}\n`, "utf8");
      ctx.writeOutcome(
        outcome({
          summary: `${slug} implemented`,
          changeSummary: `add ${file}`,
          ending: { ending: "integrate" },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug, step: "implement" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "approved",
          verdict: "approve",
          changeSummary: `add ${file}`,
          ending: { ending: "integrate" },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug, step: "review" }) },
  );
}

/** A steward turn that writes `text` over the conflicted file. */
export function scriptStewardResolve(text: string): FakeTurnHandler {
  return (req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "conflict.txt"), `${text}\n`, "utf8");
    ctx.writeOutcome(outcome({ summary: "steward resolved the conflict" }));
    return fakeTurnResult(req);
  };
}

export interface ConflictScope {
  runtime: KernelRuntime;
  repo: TmpRepo;
  reason: string;
}

/**
 * One wave whose resolve turn cannot run: the conflict is left to the wave
 * end. The task worktrees exist before the integration change lands, so the
 * conflict happens with the task branch's base already moved.
 */
export async function dispatchConflict(
  repo: TmpRepo,
  goal: string,
  checkout: string,
  harness: FakeHarness,
  scopes: Record<string, string[]>,
  onRuntime?: (runtime: KernelRuntime) => void,
): Promise<ConflictScope> {
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  onRuntime?.(runtime);
  runtime.exhaustedPools.set(GATED_POOL, { resetAt: Date.now() + 3_600_000 });
  for (const [slug, scope] of Object.entries(scopes))
    await writeTask(runtime, task(slug, { scope }));
  for (const slug of Object.keys(scopes))
    await ensureTaskWorktree(runtime, task(slug));
  // The task's turns run before the head moves; the late merge conflict is
  // then the resolve step's, not a pre-turn sync's.
  for (const [slug, scope] of Object.entries(scopes))
    await runTaskSteps(runtime, task(slug, { scope }));
  landIntegrationChange(repo, checkout);
  const reason = (await runDispatch(runtime, { ...noBound, iteration: 1 }))
    .reason;
  return { runtime, repo, reason };
}

export async function stateOf(scope: { runtime: KernelRuntime }) {
  return derive(
    await scope.runtime.store.listTasks(),
    await scope.runtime.store.listRecords(),
    scope.runtime.configs.process.flows,
  );
}

export function recordsOf(scope: { runtime: KernelRuntime }) {
  return scope.runtime.store.listRecords();
}

export function stewardTurns(records: Awaited<ReturnType<typeof recordsOf>>) {
  return records.filter((r) => r.step === "steward" && r.actor === "agent");
}

/** alpha's branch changes the file the integration head later changes too. */
export function commitAlphaConflict(repo: TmpRepo, checkout: string): void {
  fs.writeFileSync(path.join(checkout, "conflict.txt"), "alpha\n", "utf8");
  repo.git(["add", "conflict.txt"], { cwd: checkout });
  repo.git(["commit", "-m", "alpha conflict"], { cwd: checkout });
}
