import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { runProcess } from "../core/proc.js";
import { errorMessage } from "../core/text.js";
import { makeCause } from "./cause.js";
import {
  DEV_PIPELINE_STEP,
  type DevPipelineBodyResult,
  type DevPipelineError,
  type DevPipelineRunResult,
} from "./dev-cicd-types.js";
import { devCicdGateName, recoverCicdConcern } from "./dev-cicd-flaky.js";
import { gateTimeoutSec } from "./gate-command.js";
import {
  customPipelineBody,
  customPipelineCandidates,
  declaredTestsGate,
  settleDevPipelineLedger,
} from "./dev-cicd-ledger.js";
import { filterNewOrRegressedIdentities } from "./gate-identity-ledger.js";
import { fencedOutcome } from "./outcome.js";
import { finishWithInfraError, scriptMeta } from "./record.js";
import {
  DEFAULT_TIMEOUTS,
  DEV_PIPELINE_OUTCOMES,
  devPipelineOutcomeSchema,
  type DevPipelineOutcome,
  type KernelRuntime,
  type OpenDevCicdConcern,
  type StepRecord,
  type TaskFile,
} from "./types.js";
import { ensureTaskWorktree } from "./worktree.js";
import { taskWorktreePath } from "./worktree/names.js";

const IGNORED_STEPS = new Set([
  "architect",
  "subarchitect",
  "pm",
  "pm-validate",
  "steer-reconcile",
  "intent",
  "plan-check",
  "plan-review",
  "pack-prep",
  "packprep",
  "setup",
  "merge-checks",
  "debt",
  DEV_PIPELINE_STEP,
]);

function concernFromRecord(
  rec: StepRecord,
  tasksBySlug: ReadonlyMap<string, TaskFile>,
): OpenDevCicdConcern | undefined {
  const raised = rec.outcome?.cicdConcern;
  if (
    !raised ||
    rec.actor !== "agent" ||
    !rec.slug ||
    IGNORED_STEPS.has(rec.step)
  ) {
    return undefined;
  }
  const task = tasksBySlug.get(rec.slug);
  if (!task || task.kind !== "development") return undefined;
  return {
    concernSeq: rec.seq,
    slug: rec.slug,
    step: rec.step,
    kind: raised.kind,
    summary: raised.summary,
    ...(raised.evidence ? { evidence: raised.evidence } : {}),
    needsArchitect: false,
  };
}

function architectResolvesConcern(
  open: OpenDevCicdConcern,
  rec: StepRecord,
): boolean {
  return (
    open.needsArchitect &&
    rec.step === "architect" &&
    rec.actor === "agent" &&
    open.pipelineSeq !== undefined &&
    rec.seq > open.pipelineSeq &&
    rec.outcome?.status === "done" &&
    (rec.outcome.decision === "continue" || rec.outcome.decision === "done") &&
    rec.outcome.resolveCicdConcern !== false &&
    !rec.outcome.cicdConcern
  );
}

function stepCicdConcern(
  open: OpenDevCicdConcern,
  rec: StepRecord,
): OpenDevCicdConcern | undefined {
  if (
    rec.step === DEV_PIPELINE_STEP &&
    rec.cicdPipeline?.concernSeq === open.concernSeq
  ) {
    if (rec.cicdPipeline.outcome !== "architect design needed")
      return undefined;
    const advisory = rec.cicdPipeline.couldNotStart === true;
    return {
      ...open,
      pipelineSeq: rec.seq,
      pipelineOutcome: rec.cicdPipeline.outcome,
      pipelineSummary: rec.cicdPipeline.summary,
      needsArchitect: true,
      ...(advisory ? { blocking: false } : {}),
    };
  }
  return architectResolvesConcern(open, rec) ? undefined : open;
}

/**
 * Derives the currently open dev-raised CI/CD concern, if any. Only structured
 * `outcome.cicdConcern` on a `development` task turn raises one; free-text
 * notes never do. Once closed (`ok`, `fixed`, `temporary workaround`, or
 * resolved by an architect design), a concern never blocks again.
 */
export function openDevCicdConcern(
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
): OpenDevCicdConcern | undefined {
  const tasksBySlug = new Map(tasks.map((task) => [task.slug, task]));
  let open: OpenDevCicdConcern | undefined;

  for (const rec of records) {
    if (rec.endedAt === undefined) continue;
    open =
      open === undefined
        ? concernFromRecord(rec, tasksBySlug)
        : stepCicdConcern(open, rec);
  }

  return open;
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
 * architect design needed`) from `outcomePath` or command output. Fails loudly
 * when no valid closed outcome was emitted.
 */
export function parseDevPipelineOutput(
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
export async function resolveConcernWorktree(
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

/** Runs the configured commands under a single shared wall; the first failure names its command, and one that outlives the wall is advisory. */
async function runPipelineCommands(
  runtime: KernelRuntime,
  commands: readonly string[],
  worktree: string,
  env: Record<string, string>,
  timeoutSec: number,
): Promise<{ outputs: string[] } | DevPipelineError> {
  const outputs: string[] = [];
  const deadline = Date.now() + timeoutSec * 1000;
  for (const cmd of commands) {
    const remainingSec = (deadline - Date.now()) / 1000;
    if (remainingSec <= 0) {
      return {
        error: `devPipeline command timed out after ${timeoutSec}s: ${cmd}`,
        couldNotStart: true,
      };
    }
    const res = await runProcess({
      cmd,
      cwd: worktree,
      envAllowlist: runtime.configs.run.envAllowlist,
      env,
      timeoutSec: remainingSec,
    });
    if (res.stdout.trim().length > 0) outputs.push(res.stdout);
    if (res.aborted) return { error: `devPipeline command aborted: ${cmd}` };
    if (res.timedOut) {
      return {
        error: `devPipeline command timed out after ${timeoutSec}s: ${cmd}`,
        couldNotStart: true,
      };
    }
    if (res.code !== 0) {
      const detail =
        res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
      if (res.code === 126 || res.code === 127) {
        return {
          error: `devPipeline command could not start (${cmd}): ${detail}`,
          couldNotStart: true,
        };
      }
      return { error: `devPipeline failed (${cmd}): ${detail}` };
    }
  }
  return { outputs };
}

async function runCustomDevPipeline(
  runtime: KernelRuntime,
  iteration: number,
  concern: OpenDevCicdConcern,
  worktree: string,
  commands: readonly string[],
  outcomePath: string,
  timeoutSec: number,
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
    { iteration, flows: runtime.configs.process.flows },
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
  const env: Record<string, string> = {
    FACTORY_CICD_CONCERN_KIND: concern.kind,
    FACTORY_CICD_CONCERN_SUMMARY: concern.summary,
    FACTORY_CICD_CONCERN_SEQ: String(concern.concernSeq),
    FACTORY_CICD_CONCERN_SLUG: concern.slug,
    FACTORY_CICD_WORKTREE: worktree,
    FACTORY_CICD_OUTCOME_PATH: outcomePath,
  };
  const run = await runPipelineCommands(
    runtime,
    commands,
    worktree,
    env,
    timeoutSec,
  );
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

/**
 * Runs the configured `repo.devPipeline` commands inside the raising turn's
 * worktree and records the pipeline outcome back onto a `dev-pipeline` record.
 * When `repo.devPipeline` is empty, the kernel re-runs the concern in the
 * raising worktree, confirms named tests by kind, and skips+repairs confirmed
 * files. A `devPipeline` outcome of `temporary workaround` naming existing
 * test files enters the same skip+repair path. A pipeline that cannot start or
 * outlives its wall records an advisory architect-design-needed verdict
 * (blocking: false) instead of failing, so the launch never deadlocks on it.
 */
export async function runDevPipeline(
  runtime: KernelRuntime,
  iteration: number,
  concern: OpenDevCicdConcern,
  tasks: readonly TaskFile[],
): Promise<DevPipelineRunResult> {
  const startedAt = Date.now();
  const turn = await runtime.store.startRecord(
    scriptMeta(iteration, DEV_PIPELINE_STEP, { slug: concern.slug }),
  );
  const finishError = async (
    message: string,
  ): Promise<DevPipelineRunResult> => {
    const record = await turn.finish({
      ok: false,
      wallMs: Math.max(0, Date.now() - startedAt),
      cause: makeCause("error", message),
    });
    return { record, ok: false, error: message };
  };
  const finishAdvisory = async (
    detail: string,
  ): Promise<DevPipelineRunResult> => {
    // Nothing ran, so no identities were confirmed: the ledger stays
    // untouched and the architect consult carries the unrunnable detail.
    const record = await turn.finish({
      ok: true,
      wallMs: Math.max(0, Date.now() - startedAt),
      cicdPipeline: {
        concernSeq: concern.concernSeq,
        kind: concern.kind,
        outcome: "architect design needed",
        summary: `dev-pipeline could not run: ${detail}`,
        worktree,
        couldNotStart: true,
      },
    });
    return { record, ok: true, outcome: "architect design needed" };
  };
  const finishFailed = (
    result: DevPipelineError,
  ): Promise<DevPipelineRunResult> =>
    result.couldNotStart === true
      ? finishAdvisory(result.error)
      : finishError(result.error);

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
  const testsGate = declaredTestsGate(runtime);
  const pipelineBoundSec = testsGate ? gateTimeoutSec(testsGate) : turnAbortSec;

  let body: DevPipelineBodyResult;
  try {
    if (commands.length === 0) {
      const recovered = await recoverCicdConcern(
        runtime,
        concern,
        worktree,
        pipelineBoundSec,
        { iteration },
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
        pipelineBoundSec,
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
    return { record, ok: false, error: errorMessage(err) };
  }
}
