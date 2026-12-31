/**
 * Runs a decided infra handling: the prescribed handling's own action
 * (retry/ignore/fallback/stop-task-types/escalate/stop) and the per-task
 * replay of a host fingerprint's already-decided handling. Recording what
 * was spent stays in infra-handling; this module only executes it.
 */
import type { CheckResult } from "../core/checks/types.js";
import { recordedConcernId } from "../core/concerns.js";
import { makeCause } from "./cause.js";
import { loadConfigs, repoTarget, toLimits } from "./config.js";
import { reloadConfigsIfChanged } from "./config-reload.js";
import { latchFailedTier, resolveTurn } from "./flow-context.js";
import type { TurnTarget } from "./flow-types.js";
import { judgeTree, judgedChecks } from "./gate-tree.js";
import { newGateFailures } from "./gates.js";
import { clearHostEpoch } from "./infra-fingerprint.js";
import type { HostFaultVerdict } from "./infra-fingerprint-types.js";
import {
  clearInfraStamps,
  infraStopCause,
  infraStopDetails,
} from "./infra-gates.js";
import type {
  ApplyOptions,
  Decision,
  HandlingResult,
} from "./infra-handling-types.js";
import { loadPrompts } from "./prompts.js";
import { scriptMeta } from "./record.js";
import { resolveRoleAlias } from "./role-alias.js";
import { carrySemaphoresAcrossReload } from "./semaphores.js";
import type { KernelRuntime } from "./types.js";
import { isInfraCheck } from "./gate-predicates.js";

/** `fallback` moves the task's fix step; its first configured agent step owns it. */
export async function fixTarget(
  runtime: KernelRuntime,
  slug: string,
): Promise<TurnTarget | undefined> {
  const task = await runtime.store.readTask(slug);
  if (!task) return undefined;
  reloadConfigsIfChanged(runtime);
  const step = runtime.configs.process.flows[task.flow]?.steps.find(
    (candidate) =>
      candidate.prompt !== undefined &&
      resolveRoleAlias(candidate, runtime.configs.run.aliases) !== undefined,
  );
  const alias = step
    ? resolveRoleAlias(step, runtime.configs.run.aliases)
    : undefined;
  if (!step?.prompt || !alias) return undefined;
  return resolveTurn(runtime, step.prompt, alias, task.tier);
}

function stopResult(
  red: readonly CheckResult[],
  handling: string,
  extra?: string,
  reason?: string,
): NonNullable<HandlingResult["infra"]> {
  const details = [infraStopDetails(red, handling), extra, reason]
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join("; ");
  return { cause: infraStopCause(red), details };
}

/** Marks only the named red gates advisory; the rest of the run is unchanged. */
function advisoryFor(
  checks: readonly CheckResult[],
  gates: ReadonlySet<string>,
): CheckResult[] {
  return checks.map((check) =>
    !check.ok && gates.has(check.name) && check.advisory !== true
      ? { ...check, advisory: true }
      : check,
  );
}

/**
 * Re-reads every config layer from the goal checkout, where the infra turn
 * wrote its fix, while the launch's paths, store, limits and run-file choice
 * stay fixed; a limit fix takes effect on the next launch.
 */
function reloadConfigs(runtime: KernelRuntime): void {
  const target =
    runtime.target?.kind === "workspace"
      ? runtime.target
      : repoTarget(runtime.paths.goalCheckout);
  const launch = runtime.configs;
  const limits = runtime.limits;
  const configs = loadConfigs(target, {
    ...(launch.files?.run ? { runConfigPath: launch.files.run } : {}),
    iterations: limits.iterations,
    planCheckRounds: limits.planCheckRounds,
    onInfra: launch.run.onInfra,
    ...(limits.launchWallMs !== undefined
      ? { wallMinutes: limits.launchWallMs / 60_000 }
      : {}),
    ...(limits.usd !== undefined ? { usd: limits.usd } : {}),
    ...(limits.subscriptionUse !== undefined
      ? { subscriptionUse: limits.subscriptionUse }
      : {}),
  });
  // Carry the live in-process semaphore pool across the reload so current holders keep counting.
  carrySemaphoresAcrossReload(runtime.configs, configs);
  runtime.configs = configs;
  runtime.limits = toLimits(configs);
  runtime.prompts = loadPrompts(configs.process, target, {
    goalDir: runtime.paths.goalDir,
    aliases: configs.run.aliases,
    run: configs.run,
    runConfigPath: configs.files?.run,
    repo: configs.repo,
  });
}

/** `retry`: reload the fixed config, then run the failing gates once more. */
async function retryAfterFix(opts: ApplyOptions): Promise<HandlingResult> {
  const names = new Set(opts.red.map((check) => check.name));
  try {
    reloadConfigs(opts.runtime);
  } catch (err) {
    return {
      checks: opts.checks,
      infra: {
        cause: infraStopCause(opts.red),
        details: `infra verdict (retry): config still invalid: ${(err as Error).message}`,
      },
    };
  }
  const fresh = judgedChecks(
    await judgeTree({
      env: opts.runtime,
      cwd: opts.worktree,
      only: names,
      leasePriority: opts.leasePriority,
      reuse: "none",
    }),
  );
  const byName = new Map(fresh.map((check) => [check.name, check]));
  const checks = opts.checks.flatMap((check) => {
    if (!names.has(check.name)) return [check];
    const next = byName.get(check.name);
    return next ? [next] : [];
  });
  const red = newGateFailures(checks, opts.preexisting);
  if (red.length === 0 || !red.every(isInfraCheck)) {
    if (!checks.some((check) => !check.ok && isInfraCheck(check))) {
      clearHostEpoch(opts.runtime);
    }
    return { checks };
  }
  return {
    checks,
    infra: {
      cause: infraStopCause(red),
      details: infraStopDetails(red, "retry"),
    },
  };
}

/** `fallback`: latch the fix step's primary leg and let normal adjudication run on its next. */
function moveToFallback(
  opts: ApplyOptions,
  target: TurnTarget | undefined,
): HandlingResult {
  const primary = target?.tiers[0];
  if (!primary) return { checks: opts.checks };
  latchFailedTier(opts.runtime, primary);
  return {
    checks: clearInfraStamps(
      opts.checks,
      new Set(opts.red.map((check) => check.name)),
    ),
  };
}

/** `escalate`: one concern raised for the infra incident. */
async function forwardConcern(
  opts: ApplyOptions,
  decision: Decision,
): Promise<void> {
  const gates = [...new Set(opts.red.map((check) => check.name))]
    .sort()
    .join(", ");
  const where = opts.slug ? `task "${opts.slug}"` : "the goal head";
  const why = decision.reason ? `; ${decision.reason}` : "";
  const text = `infra incident on ${where} (${opts.source}): gate ${gates} reported ${infraStopCause(opts.red)}${why}; the architect owns the next move`;
  const concern = {
    kind: "risk" as const,
    text,
    evidence: opts.worktree,
  };
  await opts.runtime.store.appendRecord(scriptMeta(opts.iteration, "infra"), {
    ok: false,
    cause: makeCause("infra", `escalated to the architect: ${text}`),
    outcome: {
      status: "done",
      summary: `infra incident escalated: ${text}`,
      concerns: [concern],
      forward: [],
    },
  });
  // The architect owns this one: an empty hold says it blocks no task, so the
  // wave-end PM never spends a turn judging an infra escalation.
  await opts.runtime.store.mailbox.write(
    "holds",
    `${recordedConcernId(concern)}.yaml`,
    "slugs: []\ngoal: false\n",
  );
}

export async function execute(
  opts: ApplyOptions,
  decision: Decision,
  gates: readonly string[],
  taskTypes: readonly string[],
): Promise<HandlingResult> {
  switch (decision.handling) {
    case "retry":
      return retryAfterFix(opts);
    case "ignore":
      return { checks: advisoryFor(opts.checks, new Set(gates)) };
    case "fallback":
      return moveToFallback(opts, decision.target);
    case "stop-task-types":
      return {
        checks: opts.checks,
        infra: stopResult(
          opts.red,
          "stop-task-types",
          `blocked task types: ${taskTypes.join(", ")}`,
          decision.reason,
        ),
      };
    case "escalate":
      await forwardConcern(opts, decision);
      return {
        checks: opts.checks,
        infra: stopResult(opts.red, "escalate", undefined, decision.reason),
      };
    case "stop":
      return {
        checks: opts.checks,
        infra: stopResult(opts.red, "stop"),
      };
  }
}

/** Replays a host fingerprint's already-decided handling without recording it again. */
export async function executeCachedHostHandling(
  opts: ApplyOptions,
  cached: HostFaultVerdict,
  gates: readonly string[],
): Promise<HandlingResult> {
  const escalateCached = async (): Promise<HandlingResult> => {
    if (!cached.concernForwarded) {
      cached.concernForwarded = true;
      await forwardConcern(opts, {
        handling: "escalate",
        ...(cached.reason !== undefined ? { reason: cached.reason } : {}),
      });
    }
    return {
      checks: opts.checks,
      infra: stopResult(opts.red, "escalate", undefined, cached.reason),
    };
  };
  switch (cached.handling) {
    case "retry":
      return retryAfterFix(opts);
    case "ignore":
      return { checks: advisoryFor(opts.checks, new Set(gates)) };
    case "stop":
      return {
        checks: opts.checks,
        infra: stopResult(opts.red, "stop"),
      };
    case "stop-task-types":
      return {
        checks: opts.checks,
        infra: stopResult(
          opts.red,
          "stop-task-types",
          `blocked task types: ${(cached.incident.taskTypes ?? []).join(", ")}`,
          cached.reason,
        ),
      };
    case "escalate":
      return escalateCached();
    case "fallback": {
      const target = opts.slug
        ? await fixTarget(opts.runtime, opts.slug)
        : undefined;
      if (!target || target.tiers.length < 2) return escalateCached();
      return moveToFallback(opts, target);
    }
    default:
      return { checks: opts.checks };
  }
}
