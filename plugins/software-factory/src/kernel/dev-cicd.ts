import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { runProcess } from "../core/proc.js";
import { errorMessage } from "../core/text.js";
import { makeCause } from "./cause.js";
import { skipAndOpenRepair } from "./cicd-repair.js";
import {
  DEV_PIPELINE_STEP,
  type DevPipelineRunResult,
} from "./dev-cicd-types.js";
import { recoverFlakyConcern } from "./dev-cicd-flaky.js";
import { fencedOutcome } from "./outcome.js";
import { scriptMeta } from "./record.js";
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
    return {
      ...open,
      pipelineSeq: rec.seq,
      pipelineOutcome: rec.cicdPipeline.outcome,
      pipelineSummary: rec.cicdPipeline.summary,
      needsArchitect: true,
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

function parsePipelineValue(
  raw: unknown,
  fallbackSummary: string,
): { outcome: DevPipelineOutcome; summary: string } | undefined {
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
  return { outcome: parsed.data, summary };
}

function parseYamlCandidate(
  text: string,
  fallbackSummary: string,
): { outcome: DevPipelineOutcome; summary: string } | undefined {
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
): { outcome: DevPipelineOutcome; summary: string } | { error: string } {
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

/** Runs the configured commands in order; the first failure names its command. */
async function runPipelineCommands(
  runtime: KernelRuntime,
  commands: readonly string[],
  worktree: string,
  env: Record<string, string>,
  timeoutSec: number,
): Promise<{ outputs: string[] } | { error: string }> {
  const outputs: string[] = [];
  for (const cmd of commands) {
    const res = await runProcess({
      cmd,
      cwd: worktree,
      envAllowlist: runtime.configs.run.envAllowlist,
      env,
      timeoutSec,
    });
    if (res.stdout.trim().length > 0) outputs.push(res.stdout);
    if (res.aborted) return { error: `devPipeline command aborted: ${cmd}` };
    if (res.timedOut) return { error: `devPipeline command timed out: ${cmd}` };
    if (res.code !== 0) {
      const detail =
        res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
      return { error: `devPipeline failed (${cmd}): ${detail}` };
    }
  }
  return { outputs };
}

/**
 * Runs the configured `repo.devPipeline` commands inside the raising turn's
 * worktree and records the pipeline outcome back onto a `dev-pipeline` record.
 * A `flaky` concern with no `repo.devPipeline` is re-run by the kernel in the
 * raising worktree; green closes it and red routes it to the architect.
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

  const commands: readonly string[] = runtime.configs.repo.devPipeline ?? [];
  if (commands.length === 0 && concern.kind !== "flaky") {
    return finishError(
      `repo.devPipeline is not configured to handle ${concern.kind} CI/CD concern on "${concern.slug}"`,
    );
  }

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

  const timeoutSec = runtime.limits.turnMinutes
    ? runtime.limits.turnMinutes * 60
    : Math.ceil(DEFAULT_TIMEOUTS.wallMs / 1000);

  const finishPipeline = async (
    outcome: DevPipelineOutcome,
    summary: string,
  ): Promise<DevPipelineRunResult> => {
    const record = await turn.finish({
      ok: true,
      wallMs: Math.max(0, Date.now() - startedAt),
      cicdPipeline: {
        concernSeq: concern.concernSeq,
        kind: concern.kind,
        outcome,
        summary,
        worktree,
      },
    });
    return { record, ok: true, outcome };
  };

  if (commands.length === 0) {
    const recovered = await recoverFlakyConcern(
      runtime,
      concern,
      worktree,
      timeoutSec,
    );
    if ("error" in recovered) return finishError(recovered.error);
    if (recovered.skipTests) {
      const repair = await skipAndOpenRepair(
        runtime,
        concern,
        recovered.skipTests,
        concern.summary,
      );
      return finishPipeline(
        recovered.outcome,
        `${recovered.summary}; repair task ${repair}`,
      );
    }
    return finishPipeline(recovered.outcome, recovered.summary);
  }

  const env: Record<string, string> = {
    FACTORY_CICD_CONCERN_KIND: concern.kind,
    FACTORY_CICD_CONCERN_SUMMARY: concern.summary,
    FACTORY_CICD_CONCERN_SEQ: String(concern.concernSeq),
    FACTORY_CICD_CONCERN_SLUG: concern.slug,
    FACTORY_CICD_WORKTREE: worktree,
    FACTORY_CICD_OUTCOME_PATH: turn.outcomePath,
  };

  const run = await runPipelineCommands(
    runtime,
    commands,
    worktree,
    env,
    timeoutSec,
  );
  if ("error" in run) return finishError(run.error);

  const parsed = parseDevPipelineOutput(
    run.outputs.join("\n"),
    turn.outcomePath,
  );
  if ("error" in parsed) {
    return finishError(parsed.error);
  }

  return finishPipeline(parsed.outcome, parsed.summary);
}
