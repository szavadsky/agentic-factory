import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { getClock } from "../core/clock.js";
import { removeTreeSync } from "../core/fs-retry.js";
import { HOST_SPEED_MEASUREMENT_ENV } from "../core/host-speed.js";
import { LEASE_PRIORITY_ENV } from "../core/lease-priority.js";
import { LeaseAbortedError } from "../core/lease-store.js";
import { hostOs } from "../core/os/index.js";
import type { HostPlatform } from "../core/os/types.js";
import { runProcess, type ProcessResult } from "../core/proc.js";
import {
  encodeRunBudget,
  RUN_BUDGET_ENV,
  RUN_TIMEOUT_EXIT_CODE,
  RUN_WAITS_PATH_ENV,
  runWaitsMs,
} from "../core/run-budget.js";
import { TEST_DURATIONS_PATH_ENV } from "../core/test-durations.js";
import { errorMessage } from "../core/text.js";
import { coalesceRepeat, finishFailedRun } from "./dev-cicd-admission.js";
import { devCicdGateName, recoverCicdConcern } from "./dev-cicd-flaky.js";
import { devCicdGateCatalog } from "./dev-cicd-gates.js";
import { deriveCicdIncidents } from "./dev-cicd-incidents.js";
import { pipelineStartError } from "./dev-cicd-infra.js";
import {
  customPipelineBody,
  customPipelineCandidates,
  declaredTestsGate,
  settleDevPipelineLedger,
} from "./dev-cicd-ledger.js";
import {
  DEV_PIPELINE_STEP,
  type DevPipelineBodyResult,
  type DevPipelineError,
  type DevPipelineRunResult,
} from "./dev-cicd-types.js";
import { createGateWaitLog, resolveGateRunBudget } from "./gate-budget.js";
import type { ResolvedGateBudget } from "./gate-budget-types.js";
import { gateTimeoutSec } from "./gate-command.js";
import { filterNewOrRegressedIdentities } from "./gate-identity-ledger.js";
import { GATE_DEADLINE_ENV } from "./gates-deadline.js";
import { REPAIR_LEASE_PRIORITY } from "./next.js";
import { fencedOutcome } from "./outcome.js";
import { finishWithInfraError, scriptMeta } from "./record.js";
import {
  DEFAULT_TIMEOUTS,
  DEV_PIPELINE_OUTCOMES,
  type DevPipelineOutcome,
  devPipelineOutcomeSchema,
  type KernelRuntime,
  type OpenDevCicdConcern,
  type StepRecord,
  type TaskFile,
} from "./types.js";
import { taskWorktreePath } from "./worktree/names.js";
import { ensureTaskWorktree } from "./worktree.js";

// Room above a computed test gate budget for non-suite devPipeline steps.
const DEV_PIPELINE_OVERHEAD_MS = 180_000;

/**
 * Derives the pending dev-raised CI/CD incident, if any: the earliest raise
 * without a standing disposition. Exact repeats of a pending incident merge;
 * repeats of an owned incident stay pending with `repeatOf` for the pipeline
 * admission to coalesce without another suite.
 */
export function openDevCicdConcern(
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
): OpenDevCicdConcern | undefined {
  return deriveCicdIncidents(tasks, records).concern;
}

interface ParsedPipelineOutput {
  outcome: DevPipelineOutcome;
  summary: string;
  files?: string[];
}

function stringList(raw: unknown): string[] | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? [trimmed] : undefined;
  }
  if (!Array.isArray(raw)) return undefined;
  const items = raw
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return items.length > 0 ? items : undefined;
}

function parsePipelineValue(
  raw: unknown,
  fallbackSummary: string,
): ParsedPipelineOutput | undefined {
  if (typeof raw === "string") {
    const parsed = devPipelineOutcomeSchema.safeParse(raw.trim());
    return parsed.success
      ? { outcome: parsed.data, summary: fallbackSummary }
      : undefined;
  }
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const parsed = devPipelineOutcomeSchema.safeParse(obj.outcome);
  if (!parsed.success) return undefined;
  const summary =
    typeof obj.summary === "string" && obj.summary.trim().length > 0
      ? obj.summary.trim()
      : fallbackSummary;
  const files = [
    ...(stringList(obj.tests) ?? []),
    ...(stringList(obj.files) ?? []),
  ];
  return {
    outcome: parsed.data,
    summary,
    ...(files.length > 0 ? { files } : {}),
  };
}

function parseYamlCandidate(
  text: string,
  fallbackSummary: string,
): ParsedPipelineOutput | undefined {
  try {
    return parsePipelineValue(yaml.parse(text), fallbackSummary);
  } catch {
    return undefined;
  }
}

/**
 * Extracts a closed `DevPipelineOutcome` (`ok | fixed | temporary workaround |
 * cannot close`) from `outcomePath` or command output. Fails loudly
 * when no valid closed outcome was emitted.
 */
function parseDevPipelineOutput(
  stdout: string,
  outcomePath?: string,
): ParsedPipelineOutput | { error: string } {
  const defaultSummary = "dev pipeline completed";
  if (outcomePath && fs.existsSync(outcomePath)) {
    const fromFile = parseYamlCandidate(
      fs.readFileSync(outcomePath, "utf8"),
      defaultSummary,
    );
    if (fromFile) return fromFile;
    return {
      error: `invalid devPipeline outcome at ${outcomePath}: expected outcome in (${DEV_PIPELINE_OUTCOMES.join(" | ")})`,
    };
  }
  const fenced = fencedOutcome(stdout);
  if (fenced !== null) {
    const fromFence = parseYamlCandidate(fenced, defaultSummary);
    if (fromFence) return fromFence;
  }
  const trimmed = stdout.trim();
  if (trimmed.length > 0) {
    const whole = parseYamlCandidate(trimmed, defaultSummary);
    if (whole) return whole;
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    for (let i = lines.length - 1; i >= 0; i--) {
      const candidate = parseYamlCandidate(lines[i]!, defaultSummary);
      if (candidate) return candidate;
    }
  }
  return {
    error: `devPipeline reported no valid outcome (${DEV_PIPELINE_OUTCOMES.join(" | ")})`,
  };
}

/** Resolves the raising turn's worktree directory. */
async function resolveConcernWorktree(
  runtime: KernelRuntime,
  tasks: readonly TaskFile[],
  concern: OpenDevCicdConcern,
): Promise<string> {
  const wt = taskWorktreePath(runtime, concern.slug);
  if (fs.existsSync(wt)) return wt;
  const task = tasks.find((candidate) => candidate.slug === concern.slug);
  if (task && fs.existsSync(path.join(runtime.paths.goalCheckout, ".git"))) {
    const ensured = await ensureTaskWorktree(runtime, task);
    if (ensured.error) throw new Error(ensured.error);
    return ensured.path;
  }
  return wt;
}

function pipelineCommandError(
  res: ProcessResult,
  cmd: string,
  cleanupSuffix: string,
  timeout: (cmd: string, suffix?: string) => DevPipelineError,
): DevPipelineError {
  const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
  if (res.code === RUN_TIMEOUT_EXIT_CODE) {
    return timeout(cmd, `${cleanupSuffix}; ${detail}`);
  }
  const startError = pipelineStartError(res.code, cmd, detail);
  if (startError) return startError;
  return { error: `devPipeline failed (${cmd}): ${detail}` };
}

/** Runs the configured commands under a single shared active budget that excludes recorded waits; the first failure names its command, and one that outlives the budget is advisory. */
async function runPipelineCommands(
  commands: readonly string[],
  worktree: string,
  env: Record<string, string | undefined>,
  limitMs: number,
): Promise<{ outputs: string[] } | DevPipelineError> {
  const outputs: string[] = [];
  const timeoutLabel = `${limitMs / 1000}s`;
  const timeout = (cmd: string, suffix = ""): DevPipelineError => ({
    error: `devPipeline command timed out after ${timeoutLabel}: ${cmd}${suffix}`,
    couldNotStart: true,
  });
  const waitLog = createGateWaitLog();
  const runEnv = { ...env, [RUN_WAITS_PATH_ENV]: waitLog.waitsPath };
  const clock = getClock();
  try {
    let remainingMs = limitMs;
    for (const cmd of commands) {
      if (remainingMs <= 0) return timeout(cmd);
      fs.writeFileSync(waitLog.waitsPath, "");
      const startedMono = clock.monotonic();
      const res = await runProcess({
        cmd,
        cwd: worktree,
        env: runEnv,
        budget: { limitMs: remainingMs, waitsPath: waitLog.waitsPath },
      });
      if (res.stdout.trim().length > 0) outputs.push(res.stdout);
      const cleanupSuffix = res.cleanupUnresolved
        ? `; ${res.cleanupUnresolved}`
        : "";
      if (res.aborted)
        return { error: `devPipeline command aborted: ${cmd}${cleanupSuffix}` };
      if (res.timedOut) return timeout(cmd, cleanupSuffix);
      if (res.code !== 0) {
        return pipelineCommandError(res, cmd, cleanupSuffix, timeout);
      }
      const waitedMs = runWaitsMs(waitLog.waitsPath, clock.now());
      remainingMs -= Math.max(0, clock.monotonic() - startedMono - waitedMs);
    }
    return { outputs };
  } finally {
    removeTreeSync(waitLog.dir);
  }
}

async function runCustomDevPipeline(
  runtime: KernelRuntime,
  iteration: number,
  concern: OpenDevCicdConcern,
  worktree: string,
  commands: readonly string[],
  outcomePath: string,
  limitMs: number,
  gateBudget: ResolvedGateBudget | undefined,
): Promise<DevPipelineBodyResult | DevPipelineError> {
  const gateName = devCicdGateName(runtime, concern);
  const candidateIdentities = customPipelineCandidates(
    gateName,
    concern,
    worktree,
  );
  const consulted = await filterNewOrRegressedIdentities(
    runtime.store,
    candidateIdentities,
    {
      iteration,
      flows: runtime.configs.process.flows,
      gateCatalog: devCicdGateCatalog(runtime),
    },
  );
  if (consulted.newOrRegressed.length === 0) {
    return {
      outcome: "ok",
      summary:
        "known failure identity already owned in gate ledger; skipping duplicate routing",
      routedIdentities: [],
      resolvedIdentities: [],
      flippedIdentities: [],
    };
  }
  const env: Record<string, string | undefined> = {
    FACTORY_CICD_CONCERN_KIND: concern.kind,
    FACTORY_CICD_CONCERN_SUMMARY: concern.summary,
    FACTORY_CICD_CONCERN_SEQ: String(concern.concernSeq),
    FACTORY_CICD_CONCERN_SLUG: concern.slug,
    FACTORY_CICD_WORKTREE: worktree,
    FACTORY_CICD_OUTCOME_PATH: outcomePath,
    [GATE_DEADLINE_ENV]: undefined,
    [RUN_BUDGET_ENV]: gateBudget
      ? encodeRunBudget(gateBudget.budget)
      : undefined,
    [HOST_SPEED_MEASUREMENT_ENV]: gateBudget?.hostSpeed
      ? JSON.stringify(gateBudget.hostSpeed)
      : undefined,
    [TEST_DURATIONS_PATH_ENV]: gateBudget?.durationsPath,
    [LEASE_PRIORITY_ENV]: String(REPAIR_LEASE_PRIORITY),
  };
  const run = await runPipelineCommands(commands, worktree, env, limitMs);
  if ("error" in run) return run;
  const parsed = parseDevPipelineOutput(run.outputs.join("\n"), outcomePath);
  if ("error" in parsed) return parsed;
  return customPipelineBody(
    parsed,
    concern,
    gateName,
    worktree,
    candidateIdentities,
    consulted.newOrRegressed,
  );
}

async function resolvePipelineBound(
  runtime: KernelRuntime,
  worktree: string,
  platform: HostPlatform,
  turnAbortSec: number,
  hasPipeline: boolean,
): Promise<{
  boundSec: number;
  limitMs: number;
  gateBudget?: ResolvedGateBudget;
}> {
  const testsGate = declaredTestsGate(runtime);
  if (!testsGate) {
    return { boundSec: turnAbortSec, limitMs: Math.round(turnAbortSec * 1000) };
  }
  const gateBudget = await resolveGateRunBudget({
    cwd: worktree,
    gate: testsGate,
    command: testsGate.command,
    platform,
    env: process.env,
  });
  if (gateBudget) {
    const limitMs =
      gateBudget.budget.limitMs + (hasPipeline ? DEV_PIPELINE_OVERHEAD_MS : 0);
    return { boundSec: limitMs / 1000, limitMs, gateBudget };
  }
  const boundSec = gateTimeoutSec(testsGate, platform);
  return { boundSec, limitMs: Math.round(boundSec * 1000) };
}

/**
 * Runs the configured `repo.devPipeline` commands inside the raising turn's
 * worktree and records the pipeline outcome back onto a `dev-pipeline` record.
 * When `repo.devPipeline` is empty, the kernel re-runs the concern in the
 * raising worktree, confirms named tests by kind, and skips+repairs confirmed
 * files. A `devPipeline` outcome of `temporary workaround` naming existing
 * test files enters the same skip+repair path. A pipeline that cannot start or
 * outlives its wall records an advisory `cannot close` verdict
 * (blocking: false, no repair opened) instead of failing, so the launch
 * never deadlocks on it. A run that reports `cannot close` opens an
 * emergency repair task via the ledger settle.
 */
export async function runDevPipeline(
  runtime: KernelRuntime,
  iteration: number,
  concern: OpenDevCicdConcern,
  tasks: readonly TaskFile[],
  platform: HostPlatform = hostOs().platform,
): Promise<DevPipelineRunResult> {
  const startedAt = Date.now();
  const turn = await runtime.store.startRecord(
    scriptMeta(iteration, DEV_PIPELINE_STEP, { slug: concern.slug }),
  );
  const finishError = (message: string) =>
    finishFailedRun(turn, startedAt, message);
  const finishAdvisory = async (
    detail: string,
  ): Promise<DevPipelineRunResult> => {
    // Nothing ran, so no identities were confirmed: the ledger stays
    // untouched and the incident stays pending and advisory with the unrunnable detail.
    const record = await turn.finish({
      ok: true,
      wallMs: Math.max(0, Date.now() - startedAt),
      cicdPipeline: {
        concernSeq: concern.concernSeq,
        kind: concern.kind,
        outcome: "cannot close",
        summary: `dev-pipeline could not run: ${detail}`,
        worktree,
        couldNotStart: true,
      },
    });
    return { record, ok: true, outcome: "cannot close" };
  };
  const finishFailed = (
    result: DevPipelineError,
  ): Promise<DevPipelineRunResult> =>
    result.couldNotStart === true
      ? finishAdvisory(result.error)
      : finishError(result.error);

  const coalescedRepeat = await coalesceRepeat(
    runtime,
    concern,
    turn,
    startedAt,
  );
  if (coalescedRepeat) return coalescedRepeat;

  let worktree: string;
  try {
    worktree = await resolveConcernWorktree(runtime, tasks, concern);
  } catch (err) {
    return finishError(errorMessage(err));
  }
  if (!fs.existsSync(worktree)) {
    return finishError(
      `raising turn worktree does not exist for "${concern.slug}": ${worktree}`,
    );
  }

  const turnAbortSec = runtime.limits.turnMinutes
    ? runtime.limits.turnMinutes * 60
    : Math.ceil(DEFAULT_TIMEOUTS.abortMs / 1000);
  const commands: readonly string[] = runtime.configs.repo.devPipeline ?? [];
  const {
    boundSec: pipelineBoundSec,
    limitMs,
    gateBudget,
  } = await resolvePipelineBound(
    runtime,
    worktree,
    platform,
    turnAbortSec,
    commands.length > 0,
  );

  let body: DevPipelineBodyResult;
  try {
    if (commands.length === 0) {
      const recovered = await recoverCicdConcern(
        runtime,
        concern,
        worktree,
        pipelineBoundSec,
        { iteration, platform },
      );
      if ("error" in recovered) return finishFailed(recovered);
      body = {
        outcome: recovered.outcome,
        summary: recovered.summary,
        ...(recovered.skipTests ? { skipTests: recovered.skipTests } : {}),
        routedIdentities: recovered.routedIdentities ?? [],
        resolvedIdentities: recovered.resolvedIdentities ?? [],
        flippedIdentities: recovered.flippedIdentities ?? [],
      };
    } else {
      const custom = await runCustomDevPipeline(
        runtime,
        iteration,
        concern,
        worktree,
        commands,
        turn.outcomePath,
        limitMs,
        gateBudget,
      );
      if ("error" in custom) return finishFailed(custom);
      body = custom;
    }

    const summary = await settleDevPipelineLedger(
      runtime,
      iteration,
      turn.meta.seq,
      concern,
      body,
      { recordDir: turn.dir, outcomePath: turn.outcomePath },
    );
    const record = await turn.finish({
      ok: true,
      wallMs: Math.max(0, Date.now() - startedAt),
      cicdPipeline: {
        concernSeq: concern.concernSeq,
        kind: concern.kind,
        outcome: body.outcome,
        summary,
        worktree,
      },
    });
    return { record, ok: true, outcome: body.outcome };
  } catch (err) {
    const record = await finishWithInfraError(turn, err);
    // The launch's abort is a cancellation, not a failed pipeline.
    if (err instanceof LeaseAbortedError) throw err;
    return { record, ok: false, error: errorMessage(err) };
  }
}
