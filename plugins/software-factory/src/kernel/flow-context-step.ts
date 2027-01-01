/**
 * Flow step resolution and the turn a step's target runs: the flow and step
 * lookup, which turns are fixes or follow-ups, and the alternate alias a
 * repeated failure escalates to.
 */

import type { SessionRef, StopRemedy } from "../harness/types.js";
import { isCrashStop, isRecoverySealedCrash } from "./cause.js";
import {
  frontTarget,
  frontTaskClass,
  lastFrontRecord,
} from "./flow-context-front.js";
import { resumePriors } from "./flow-context-history.js";
import { flowStepById, redStep } from "./flow-steps.js";
import { repairFields, resolveTurn } from "./flow-context-targets.js";
import type { TurnTarget } from "./flow-types.js";
import { launchKindOf } from "./launch-kind.js";
import {
  isStoppedTaskSettlerStep,
  stoppedTaskSettlerStep,
} from "./pending-signal.js";
import { bySeq } from "./record-time.js";
import {
  agentSteps,
  isAcceptanceStep,
  isVerdictStep,
  launchesBefore,
} from "./review.js";
import { resolveRoleAlias } from "./role-alias.js";
import type {
  FlowDefinition,
  FlowStep,
  KernelRuntime,
  StepRecord,
  TaskFile,
  TaskState,
  TurnSpec,
} from "./types.js";

export function flowOf(runtime: KernelRuntime, task: TaskFile): FlowDefinition {
  const flow = runtime.configs.process.flows[task.flow];
  if (!flow) throw new Error(`flow "${task.flow}" is not configured`);
  return flow;
}

export function findStep(flow: FlowDefinition, id: string): FlowStep {
  const step = flowStepById(flow, id);
  if (step) return step;
  if (isStoppedTaskSettlerStep(id, flow)) return stoppedTaskSettlerStep(flow);
  throw new Error(`flow has no step "${id}"`);
}

/** A candidate alias applies only when the run config defines it. */
function configuredAlias(
  candidate: string | undefined,
  aliases: KernelRuntime["configs"]["run"]["aliases"],
): string | undefined {
  return candidate && Object.prototype.hasOwnProperty.call(aliases, candidate)
    ? candidate
    : undefined;
}

/**
 * Gates run after a productive turn, immediately before an acceptance step
 * (QA or review, or the end). QA and the reviewer read the already-gated tree.
 * In a DAG flow every productive turn gates: a parallel branch may read the
 * previous branch's tree, so the seam between ready steps is a gate too.
 */
export function checksDue(flow: FlowDefinition, id: string): boolean {
  // A target-only settler or conflict/red repair step never enters the normal
  // sequence; its gates are decided below.
  if (
    isStoppedTaskSettlerStep(id, flow) &&
    !flow.steps.some((step) => step.id === id)
  )
    return false;
  // A conflict or red-gate repair move the tree outside the flow order: the
  // gates that judge and re-merge it always run after.
  if (flow.on?.conflict?.id === id || flow.on?.red?.id === id) return true;
  if (flow.dag === true) return true;
  const steps = agentSteps(flow);
  const next = steps[steps.findIndex((s) => s.id === id) + 1];
  return !next || isAcceptanceStep(next);
}

export function isFixTurn(
  flow: FlowDefinition,
  state: TaskState,
  stepId: string,
): boolean {
  const bumped = state.round > 1 || state.gateFix === true;
  if (!bumped) return false;
  const steps = agentSteps(flow);
  if (steps[0]?.id === stepId) return true;
  if (redStep(flow)?.id === stepId) return true;
  // A DAG's parallel steps and a judge's explicit change target also replay
  // after a round, so a later round of any productive step of one is a fix turn.
  const productive = steps.filter((step) => !isVerdictStep(step));
  const targeted = steps.some((step) => step.changes?.to === stepId);
  return (
    (flow.dag === true || targeted) &&
    state.round > 1 &&
    productive.some((step) => step.id === stepId)
  );
}

/** Whether a step's followUp lets a later turn resume this turn's session. */
export function followUpAllowsReuse(step: FlowStep): boolean {
  const followUp = step.followUp ?? { mode: "same-session" };
  if (followUp.mode === "de-novo") return false;
  if (followUp.mode === "different-model") return followUp.keepSession === true;
  return true;
}

/**
 * Whether this turn repeats its step: the productive step's fix turn, or an
 * acceptance round after the first. The step's follow-up mode applies here; a
 * failure-kind retry in the same round belongs to `alternates` instead.
 */
function isFollowUpTurn(
  flow: FlowDefinition,
  state: TaskState,
  stepId: string,
): boolean {
  return isAcceptanceStep(findStep(flow, stepId))
    ? state.round > 1
    : isFixTurn(flow, state, stepId);
}

/**
 * The prompt and alias that actually run this step: a `different-model`
 * follow-up turn keeps the step's prompt and moves to the follow-up alias when
 * it names a configured alias.
 */
function stepTurn(
  runtime: KernelRuntime,
  task: TaskFile,
  state: TaskState,
  stepId: string,
): TurnSpec {
  const flow = flowOf(runtime, task);
  const step = findStep(flow, stepId);
  const aliases = runtime.configs.run.aliases;
  const resolvedAlias = resolveRoleAlias(step, aliases);
  if (!step.prompt || !resolvedAlias) {
    throw new Error(
      `flow "${task.flow}": step "${stepId}" needs a prompt and an alias`,
    );
  }
  const followUp = step.followUp;
  if (
    followUp?.mode === "different-model" &&
    isFollowUpTurn(flow, state, stepId)
  ) {
    return {
      prompt: step.prompt,
      alias: configuredAlias(followUp.alias, aliases) ?? resolvedAlias,
      repairPrompt: step.repairPrompt,
      unfinishedPrompt: step.unfinishedPrompt,
      deliverable: step.deliverable,
    };
  }
  return {
    prompt: step.prompt,
    alias: resolvedAlias,
    repairPrompt: step.repairPrompt,
    unfinishedPrompt: step.unfinishedPrompt,
    deliverable: step.deliverable,
  };
}

/**
 * The ladder's "same agent": a trivial task runs its implement step on the
 * front's target, in the front's session. Fix turns keep that target, so they
 * resume the same session chain by alias.
 */
export function isTrivialImplementTurn(
  runtime: KernelRuntime,
  task: TaskFile,
  _state: TaskState,
  stepId: string,
): boolean {
  const flow = flowOf(runtime, task);
  const step = findStep(flow, stepId);
  return (
    !isVerdictStep(step) &&
    frontTaskClass(runtime, task) === "trivial" &&
    flow.steps.length === 1 &&
    step.id === flow.steps[0]?.id
  );
}

/**
 * Whether the step's next turn resumes a turn that ended in a crash-class
 * stop: the task's latest record for this step, at the task's current
 * revision, was a crash stop (sealed by recovery after the process died, or
 * reported by the harness). The next turn starts de novo with the resume
 * note, not from the stored session (a trivial turn keeps the front's, and a
 * settler turn its reviewer's): a crash may mean the session cannot be carried.
 */
export function isRelaunchStep(
  records: readonly StepRecord[],
  slug: string,
  stepId: string,
  revision: number,
): boolean {
  return crashedLatest(records, slug, stepId, revision) !== undefined;
}

/**
 * Whether the relaunch starts de novo: the harness reported the crash, so the
 * stored session may be what it could not carry (an overgrown tree). A crash
 * recovery sealed after the launch itself died left the session intact, so
 * that relaunch resumes it.
 */
export function relaunchesDeNovo(
  records: readonly StepRecord[],
  slug: string,
  stepId: string,
  revision: number,
): boolean {
  const crashed = crashedLatest(records, slug, stepId, revision);
  return crashed !== undefined && !isRecoverySealedCrash(crashed);
}

/** What the crash a relaunch resumes says the retry must change, if it names one. */
export function relaunchRemedy(
  records: readonly StepRecord[],
  slug: string,
  stepId: string,
  revision: number,
): StopRemedy | undefined {
  const stop = crashedLatest(records, slug, stepId, revision)?.stop;
  return stop?.kind === "infra" ? stop.remedy : undefined;
}

/** The step's latest agent record at this revision, when it ended in a crash-class stop. */
function crashedLatest(
  records: readonly StepRecord[],
  slug: string,
  stepId: string,
  revision: number,
): StepRecord | undefined {
  const latest = records
    .filter((record) => record.slug === slug && record.step === stepId)
    .sort(bySeq)
    .at(-1);
  return latest?.actor === "agent" &&
    (latest.revision ?? 0) === revision &&
    isCrashStop(latest.stop)
    ? latest
    : undefined;
}

/**
 * How many failure-kind launches the step has ended for this task: its
 * alternate position. An agent turn counts when its launch kind is `failure`, and
 * an exhausted gate-fix loop counts for the flow's productive step (the fix
 * step the checks sent back). Records are the only input, so a relaunch derives
 * the same position.
 */
export function alternatePosition(
  records: readonly StepRecord[],
  slug: string,
  stepId: string,
  flow: FlowDefinition,
): number {
  const fixStep = redStep(flow)?.id ?? agentSteps(flow)[0]?.id;
  let failures = 0;
  for (const rec of records) {
    if (rec.slug !== slug || !rec.endedAt) continue;
    if (rec.step === stepId) {
      if (rec.actor === "agent" && launchKindOf(rec) === "failure")
        failures += 1;
    } else if (
      stepId === fixStep &&
      rec.step === "park" &&
      rec.cause?.kind === "gates"
    ) {
      // Fix rounds exhausted on red gates: the fix turn ran out of rounds, so
      // the next attempt at the productive step starts on the next alternate.
      failures += 1;
    }
  }
  return failures;
}

/**
 * The alias a step runs on at this position: its own alias at zero, then the
 * alternates in order, staying on the last one once the list is spent so a
 * later amend cannot cycle back to a model that already failed.
 */
function alternateAlias(step: FlowStep, position: number): string | undefined {
  const alternates = step.alternates ?? [];
  if (position <= 0 || alternates.length === 0) return undefined;
  return alternates[Math.min(position, alternates.length) - 1];
}

/**
 * Total launches recorded for a step: glitches + change requests + failures,
 * summed from `launchesBefore`.
 */
export function stepLaunchTotal(
  records: readonly StepRecord[],
  slug: string,
  stepId: string,
  revision: number,
): number {
  const launches = launchesBefore(records, {
    step: stepId,
    seq: Number.POSITIVE_INFINITY,
    slug,
    revision,
  });
  return (
    (launches?.glitches ?? 0) +
    (launches?.changeRequests ?? 0) +
    (launches?.failures ?? 0)
  );
}

/**
 * The alias a step escalates to once its launch total reaches `afterLaunches`,
 * if configured; otherwise `undefined`.
 */
function escalationAlias(
  step: FlowStep,
  records: readonly StepRecord[],
  slug: string,
  revision: number,
): string | undefined {
  const total = stepLaunchTotal(records, slug, step.id, revision);
  if (
    step.escalation?.afterLaunches != null &&
    total >= step.escalation.afterLaunches
  ) {
    return step.escalation.alias;
  }
  return undefined;
}

/** Prior session a resumed trivial implement turn continues, if any. */
function trivialPriorSession(
  runtime: KernelRuntime,
  task: TaskFile,
  state: TaskState,
  stepId: string,
  records: readonly StepRecord[],
): SessionRef | undefined {
  const flow = flowOf(runtime, task);
  const frontAlias = resolveRoleAlias(
    runtime.configs.process.boundary.front,
    runtime.configs.run.aliases,
  );
  const own = isFixTurn(flow, state, stepId)
    ? records
        .filter(
          (r) =>
            r.slug === task.slug &&
            r.actor === "agent" &&
            r.endedAt &&
            r.session &&
            r.alias === frontAlias,
        )
        .sort(bySeq)
        .at(-1)?.session
    : undefined;
  return own ?? lastFrontRecord(records)?.session;
}

/** Prior session a resumed non-trivial step round continues on `alias`, if any. */
function stepPriorSession(
  task: TaskFile,
  state: TaskState,
  step: FlowStep,
  flow: FlowDefinition,
  alias: string,
  records: readonly StepRecord[],
): SessionRef | undefined {
  const isSettler =
    state.pendingSignal !== undefined &&
    step.id === stoppedTaskSettlerStep(flow).id;
  // A step the harness crashed relaunches de novo; see `relaunchesDeNovo`.
  if (
    !isSettler &&
    relaunchesDeNovo(records, task.slug, step.id, task.revision)
  ) {
    return undefined;
  }
  const resumes =
    isSettler ||
    isAcceptanceStep(step) ||
    isRelaunchStep(records, task.slug, step.id, task.revision) ||
    isFixTurn(flow, state, step.id);
  if (!resumes) return undefined;
  const forStep = (target: FlowStep): SessionRef | undefined => {
    if (!followUpAllowsReuse(target)) return undefined;
    const keepsAcrossSwitch =
      target.followUp?.mode === "different-model" &&
      target.followUp.keepSession === true;
    const priors = resumePriors(records, task.slug, target.id);
    return (
      keepsAcrossSwitch ? priors : priors.filter((r) => r.alias === alias)
    ).at(-1)?.session;
  };
  if (!isSettler) return forStep(step);
  const review = flow.steps.find((s) => s.review === true);
  return (
    (review ? forStep(review) : undefined) ??
    forStep(stoppedTaskSettlerStep(flow))
  );
}

export function stepTarget(
  runtime: KernelRuntime,
  task: TaskFile,
  state: TaskState,
  stepId: string,
  records: readonly StepRecord[] = [],
): TurnTarget {
  if (isTrivialImplementTurn(runtime, task, state, stepId)) {
    // The front's alias and model run the turn, but the prompt stays the
    // implementer's: the prompt names the role, not the agent's history.
    const turn = stepTurn(runtime, task, state, stepId);
    const session = trivialPriorSession(runtime, task, state, stepId, records);
    return {
      ...frontTarget(runtime, session),
      ...repairFields(turn),
      prompt: turn.prompt,
    };
  }
  const flow = flowOf(runtime, task);
  const step = findStep(flow, stepId);
  const turn = stepTurn(runtime, task, state, stepId);
  const aliases = runtime.configs.run.aliases;
  const alternate = configuredAlias(
    alternateAlias(step, alternatePosition(records, task.slug, stepId, flow)),
    aliases,
  );
  const escalated = configuredAlias(
    escalationAlias(step, records, task.slug, task.revision),
    aliases,
  );
  // Escalation (launch-count threshold) is more specific than the step's
  // alternates but less specific than a `different-model` follow-up (which
  // names the fix turn's own alias) and the task tier override. A task tier
  // still escalates the producer, alias or not. Unconfigured escalations and
  // alternates are skipped in favor of the next configured option.
  const alias =
    turn.alias === resolveRoleAlias(step, aliases)
      ? (escalated ?? alternate ?? turn.alias)
      : turn.alias;
  const tierOverride = isVerdictStep(step) ? undefined : task.tier;
  const effectiveAlias =
    tierOverride && tierOverride !== "default" ? tierOverride : alias;
  const session = stepPriorSession(
    task,
    state,
    step,
    flow,
    effectiveAlias,
    records,
  );
  return {
    ...resolveTurn(runtime, turn.prompt, alias, tierOverride, session),
    ...repairFields(turn),
  };
}
