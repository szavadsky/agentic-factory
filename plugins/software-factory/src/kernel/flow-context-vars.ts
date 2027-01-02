/**
 * The prompt variables a turn renders: its handoff findings (the latest
 * acceptance or the checks that sent it back), the gate-last-call ask, and the
 * task/worktree facts every prompt shares. `promptVars` is the composition.
 */
import type { CheckResult } from "../core/checks/types.js";
import {
  type BaseGateState,
  baselineVerdictNote,
  formatBaseGates,
  preexistingRed,
  recordedBaseGates,
  withUnrunGates,
} from "./baseline.js";
import { cutPreexisting } from "./cut-gates.js";
import { cleanlinessRevisionFindings } from "./cleanliness.js";
import { defineOutcomeSchemaVar } from "./flow-context-outcome-schema.js";
import { flowStepById } from "./flow-steps.js";
import { frontPack, standaloneUpscopeAsk } from "./flow-context-front.js";
import { followUpShrinkNote } from "./follow-up-review-verdicts.js";
import {
  authorConcerns,
  countRedGateRequests,
  fixDispositions,
  lastAcceptance,
  lastChecks,
  lastMergeChecks,
  lastReview,
  lastSettler,
  qaReportPath,
  validateReviewOutcomes,
} from "./flow-context-history.js";
import { attributedFailures, checksAttributed } from "./gate-predicates.js";
import { formatFailingChecks, newGateFailures } from "./gates.js";
import { gateCommandsText, resolveGates } from "./infra.js";
import { openUpscopeRaiseText } from "./integrate/upscope-concern.js";
import { flowStepOutcomeContract } from "./outcome.js";
import {
  outcomeSchemaPathForGoal,
  outcomeSchemaTakes,
  taskOutcomeSchema,
} from "./outcome-schemas.js";
import { multirepoNote, repoWorktreesText } from "./prompt-worktrees.js";
import {
  CHECK_HANDOFF_DEFAULTS,
  defineLazyPromptVar,
  type PromptLibrary,
} from "./prompts.js";
import { formatAcceptanceFindings, formatReviewFindings } from "./record.js";
import { bySeq } from "./record-time.js";
import {
  agentSteps,
  isAcceptanceStep,
  isLastChecksFixCall,
  isValidateAdjudicator,
  launchCounts,
} from "./review.js";
import { slowGatesText } from "./slow-fast.js";
import { simpleUpscopeAsk } from "./simple-upscope.js";
import { spikeReportPath } from "./spike-report-ref.js";
import { stoppedTaskSettlerStep } from "./pending-signal.js";
import { stoppedTaskSettlerSignalKey } from "./stopped-task-settler-fragments.js";
import type {
  FlowDefinition,
  KernelRuntime,
  StepRecord,
  TaskFile,
  TaskState,
  TaskTreeRepo,
} from "./types.js";

interface Handoff {
  review?: StepRecord;
  acceptance?: StepRecord;
  qaStep: boolean;
  checks?: StepRecord;
  base?: BaseGateState;
  checksSets: VerdictSets;
  findings: string;
}

/**
 * The red checks a record charges the task for the fix ask: the close-time
 * attribution when the record carries it, else the baseline comparison the
 * older record was judged by.
 */
function recordFailures(
  rec: StepRecord,
  preexisting: ReadonlySet<string>,
): CheckResult[] {
  if (checksAttributed(rec.checks)) return attributedFailures(rec.checks);
  return newGateFailures(rec.checks ?? [], preexisting);
}

/** The preexisting-red sets a checks verdict is judged against. */
interface VerdictSets {
  base: BaseGateState | undefined;
  baseSet: Set<string>;
  cutSet: Set<string>;
  preexisting: Set<string>;
}

/** The latest verdict sets: the recorded baseline's red gates, the cut gates, and their union. */
function latestVerdictSets(records: StepRecord[], slug: string): VerdictSets {
  const base = recordedBaseGates(records);
  const baseSet = preexistingRed(base);
  const cutSet = cutPreexisting(records, slug);
  return {
    base,
    baseSet,
    cutSet,
    preexisting: new Set([...baseSet, ...cutSet]),
  };
}

/**
 * The verdict sets a checks record was closed under. A stamped record keeps
 * the sets rebuilt from the records preceding it, so a later baseline or cut
 * replacement cannot rewrite its close-time charge or source; an unstamped
 * record takes the latest sets unchanged.
 */
function recordVerdictSets(
  rec: StepRecord,
  records: StepRecord[],
  slug: string,
  latest: VerdictSets,
): VerdictSets {
  if (!checksAttributed(rec.checks)) return latest;
  return latestVerdictSets(
    records.filter((r) => r.seq < rec.seq),
    slug,
  );
}

/** Join two finding parts, keeping a lone part as-is when the other is empty. */
function combineFindings(
  first: string,
  second: string,
  separator = "\n\n",
): string {
  if (!first) return second;
  if (!second) return first;
  return `${first}${separator}${second}`;
}

/**
 * A settler turn's findings. A settler-granted gate fix keeps the failing
 * gate output the checks handoff gave, alongside the settler's ask.
 */
function settlerFindings(
  settler: StepRecord,
  gateFix: boolean,
  checks: StepRecord | undefined,
  mergeChecks: StepRecord | undefined,
  records: StepRecord[],
  slug: string,
  latest: VerdictSets,
): string {
  const findings = settler.outcome
    ? formatAcceptanceFindings(settler.outcome)
    : "";
  if (!gateFix) return findings;
  const gateChecks = [checks, mergeChecks]
    .filter((r): r is StepRecord => Boolean(r))
    .sort(bySeq)
    .at(-1);
  if (!gateChecks?.checks) return findings;
  const sets = recordVerdictSets(gateChecks, records, slug, latest);
  const charged = recordFailures(gateChecks, sets.preexisting);
  const failing = formatFailingChecks(charged);
  const note =
    baselineVerdictNote(
      sets.base,
      gateChecks.checks,
      charged,
      sets.baseSet,
      sets.cutSet,
    ) ?? "";
  return combineFindings(findings, combineFindings(failing, note, "\n"));
}

/** The charged failing checks, with the baseline verdict note when there is one. */
function checksFindings(latest: StepRecord, sets: VerdictSets): string {
  const charged = recordFailures(latest, sets.preexisting);
  const findings = formatFailingChecks(charged);
  const note = baselineVerdictNote(
    sets.base,
    latest.checks,
    charged,
    sets.baseSet,
    sets.cutSet,
  );
  return combineFindings(findings, note ?? "", "\n");
}

/** The latest acceptance or red checks, and the last-call ask when this is the gate fix's last round. */
function readHandoff(
  records: StepRecord[],
  task: TaskFile,
  flow: FlowDefinition,
  state: TaskState | undefined,
  stepId: string | undefined,
  prompts: PromptLibrary,
): Handoff {
  const review = lastReview(records, task.slug, flow);
  const acceptance = lastAcceptance(records, task.slug, flow);
  const settler = lastSettler(records, task.slug);
  const qaStep = flowStepById(flow, stepId ?? "")?.qa === true;
  const checks = lastChecks(records, task.slug);
  const mergeChecks = lastMergeChecks(records, task.slug);
  // A settler turn's `changes` verdict is the next fix turn's findings, like a
  // review's: it is the ask that sent the work back.
  const latest = [acceptance, settler, checks, mergeChecks]
    .filter((r): r is StepRecord => Boolean(r))
    .sort(bySeq)
    .at(-1);
  const latestSets = latestVerdictSets(records, task.slug);
  const base = latestSets.base;
  let findings = "";
  if (latest === acceptance && acceptance?.outcome)
    findings = formatAcceptanceFindings(acceptance.outcome);
  else if (latest === settler && settler?.outcome)
    findings = settlerFindings(
      settler,
      state?.gateFix === true,
      checks,
      mergeChecks,
      records,
      task.slug,
      latestSets,
    );
  else if (latest?.checks)
    findings = checksFindings(
      latest,
      recordVerdictSets(latest, records, task.slug, latestSets),
    );

  const isGateLastCall =
    state?.gateLastCall === true ||
    (state === undefined &&
      (latest === checks || latest === mergeChecks) &&
      isLastChecksFixCall(flow, countRedGateRequests(records, task.slug)));
  if (state?.cleanlinessRevision === true) {
    findings = cleanlinessRevisionFindings(records, task, prompts);
  } else if (isGateLastCall) {
    const ask = prompts.render("gate-last-call").trim();
    findings = combineFindings(ask, findings);
  }
  return {
    review,
    acceptance,
    qaStep,
    checks,
    base,
    checksSets: checks
      ? recordVerdictSets(checks, records, task.slug, latestSets)
      : latestSets,
    findings,
  };
}

/** The reviewer re-judges its own prior round; QA re-judges the last acceptance. */
function priorFindings(
  qaStep: boolean,
  acceptance: StepRecord | undefined,
  review: StepRecord | undefined,
): string {
  if (qaStep)
    return acceptance?.outcome
      ? formatAcceptanceFindings(acceptance.outcome)
      : "";
  return review?.outcome ? formatReviewFindings(review.outcome) : "";
}

/** The task's environment notes as prompt bullet lines; empty when it has none. */
function formatEnvNotes(notes: string[] | undefined): string {
  return (notes ?? []).map((note) => `- ${note}`).join("\n");
}

/** The task and worktree facts every turn renders. */
function commonVars(
  runtime: KernelRuntime,
  task: TaskFile,
  worktree: string,
  round: number,
  handoff: Handoff,
  state?: TaskState,
  repos?: readonly Pick<TaskTreeRepo, "repoRoot" | "path">[],
): Record<string, string> {
  const { checks } = handoff;
  // The settler renders only the pending signal's fragments; other turns carry
  // no signal, so the includes stay empty there.
  const signalKey = stoppedTaskSettlerSignalKey(
    state?.pendingSignal?.kind,
    state?.pendingSignal?.evidence,
  );
  const vars: Record<string, string> = {
    task_path: runtime.store.tasks.path(task.slug),
    cleanliness_revision: state?.cleanlinessRevision ? "true" : "false",
    worktree,
    worktrees: repoWorktreesText(runtime, task.slug, repos),
    multirepo_note:
      task.kind === "development" && task.nogit !== true
        ? multirepoNote(runtime.configs.repo.gitBackEnd)
        : "",
    report_path:
      task.kind === "spike" && !task.nogit ? spikeReportPath(task.slug) : "",
    delivery_shape:
      task.kind === "spike"
        ? task.nogit
          ? "nogit-report"
          : "committed-report"
        : task.kind === "development" && task.nogit
          ? "nogit-development"
          : "development",
    setup_command: runtime.configs.repo.setup.join(" && ") || "none",
    findings: handoff.findings,
    pending_signal: state?.pendingSignal
      ? `${state.pendingSignal.kind}: ${state.pendingSignal.evidence}`
      : "",
    signal_key: signalKey,
    checks_tree: checks?.tree ?? CHECK_HANDOFF_DEFAULTS.checks_tree,
    round: String(round),
    base_hash: "",
    head_hash: "",
    milestone_limits: "",
  };
  // Expensive facts stay lazy: a prompt computes only what it references.
  defineLazyPromptVar(vars, "env_notes", () => formatEnvNotes(task.envNotes));
  defineLazyPromptVar(vars, "gate_commands", () =>
    gateCommandsText(runtime.store.goalDir, runtime.configs.repo.gates),
  );
  defineLazyPromptVar(vars, "checks_result", () => {
    if (!checks?.checks) return CHECK_HANDOFF_DEFAULTS.checks_result;
    const failures = formatFailingChecks(checks.checks) || "pass";
    const note =
      baselineVerdictNote(
        handoff.checksSets.base,
        checks.checks,
        recordFailures(checks, handoff.checksSets.preexisting),
        handoff.checksSets.baseSet,
        handoff.checksSets.cutSet,
      ) ?? "";
    return combineFindings(failures, note, "\n");
  });
  defineLazyPromptVar(vars, "checks_log", () =>
    checks
      ? runtime.store.records.checksLog(checks)
      : CHECK_HANDOFF_DEFAULTS.checks_log,
  );
  return vars;
}

/** The round an acceptance prompt shows: its own change-bearing call, not the task's global round. */
function promptRound(
  flow: FlowDefinition,
  stepId: string | undefined,
  round: number,
  state: TaskState | undefined,
): number {
  const step = stepId === undefined ? undefined : flowStepById(flow, stepId);
  if (!state || step === undefined || !isAcceptanceStep(step)) return round;
  return launchCounts(state.launches, step.id).changeRequests + 1;
}

export function promptVars(
  runtime: KernelRuntime,
  task: TaskFile,
  worktree: string,
  records: StepRecord[],
  round: number,
  flow: FlowDefinition,
  state?: TaskState,
  stepId?: string,
  repos?: readonly Pick<TaskTreeRepo, "repoRoot" | "path">[],
  tasks?: readonly TaskFile[],
): Record<string, string> {
  const handoff = readHandoff(
    records,
    task,
    flow,
    state,
    stepId,
    runtime.prompts,
  );
  const { qaStep, acceptance, review } = handoff;
  const step = stepId ? flowStepById(flow, stepId) : undefined;
  const lastAgent =
    step !== undefined && agentSteps(flow).at(-1)?.id === step.id;
  const firstAgent =
    step !== undefined && agentSteps(flow).at(0)?.id === step.id;
  const vars: Record<string, string> = {};
  Object.defineProperties(
    vars,
    Object.getOwnPropertyDescriptors(
      commonVars(
        runtime,
        task,
        worktree,
        promptRound(flow, stepId, round, state),
        handoff,
        state,
        repos,
      ),
    ),
  );
  const shrinkNote = followUpShrinkNote(records, task.slug);
  vars.resume_note = shrinkNote ? `tech lead shrank scope: ${shrinkNote}` : "";
  defineLazyPromptVar(vars, "qa_report_path", () =>
    qaReportPath(runtime, records, task, flow, step),
  );
  defineLazyPromptVar(vars, "base_gates", () =>
    formatBaseGates(
      withUnrunGates(
        handoff.base,
        records,
        resolveGates(runtime.store.goalDir, runtime.configs.repo.gates),
      ),
    ),
  );
  // QA carries its own kernel schema; every other step delivers the task
  // type's schema. The example is narrowed to the fields this step delivers.
  let outcomeContract: ReturnType<typeof flowStepOutcomeContract> | undefined;
  const contractOf = () =>
    (outcomeContract ??= flowStepOutcomeContract(
      step,
      task.kind,
      taskOutcomeSchema(task, runtime.configs.process.taskTypes),
      state?.resolving === true
        ? "general"
        : state?.pendingSignal !== undefined &&
            step !== undefined &&
            step.id === stoppedTaskSettlerStep(flow).id
          ? "settler"
          : undefined,
    ));
  // The standalone escalation ask for the flow's last agent; empty when
  // this task is part of an architect plan or the step's schema takes no
  // `upscope`. QA/validate findings and the outcome example are deferred until
  // a prompt (or its builder) reads them.
  defineLazyPromptVar(vars, "upscope_ask", () =>
    lastAgent && outcomeSchemaTakes(contractOf().schema, "ending")
      ? standaloneUpscopeAsk(runtime, task, records)
      : "",
  );
  defineLazyPromptVar(vars, "simple_upscope", () =>
    firstAgent ? simpleUpscopeAsk(task, tasks ?? [task], records) : "",
  );
  defineLazyPromptVar(vars, "findings", () => {
    if (
      step !== undefined &&
      isValidateAdjudicator(step) &&
      stepId !== undefined
    ) {
      const validateOutcomes = validateReviewOutcomes(
        records,
        task.slug,
        flow,
        stepId,
        round,
      );
      if (validateOutcomes !== "") return validateOutcomes;
    }
    return handoff.findings;
  });
  defineLazyPromptVar(vars, "slow_gates", () => slowGatesText(runtime));
  defineLazyPromptVar(vars, "prior_findings", () =>
    priorFindings(qaStep, acceptance, review),
  );
  defineLazyPromptVar(vars, "prior_concerns", () =>
    qaStep ? "" : authorConcerns(records, task.slug, flow, [task]),
  );
  defineLazyPromptVar(vars, "fix_dispositions", () =>
    fixDispositions(records, task.slug, flow, round, qaStep),
  );
  defineLazyPromptVar(vars, "upscope_raise", () =>
    openUpscopeRaiseText(records, task.slug, round, flow, task.revision),
  );
  defineLazyPromptVar(
    vars,
    "front_pack",
    () => frontPack(runtime, task, records) ?? "",
  );
  defineOutcomeSchemaVar(vars, task, step, contractOf);
  defineLazyPromptVar(vars, "outcome_schema_path", () =>
    outcomeSchemaPathForGoal(contractOf().schema, runtime.paths?.goalDir),
  );
  return vars;
}
