/** Reducing records and tasks into the goal's task, epic and status state. */

import { planOrderRanks } from "../../core/lease-priority.js";
import { makeCause } from "../cause.js";
import { reviewCancels } from "../execution-review-records.js";
import { reduceTask } from "./task-reduce.js";
import { followUpReviewDropInRecord } from "../follow-up-review-verdicts.js";
import {
  BUILTIN_INGESTION_IDS,
  type Cause,
  type EpicState,
  type FlowDefinition,
  type GoalDecision,
  type GoalStatus,
  type StepRecord,
  type TaskFile,
  type TaskState,
  type TaskStatus,
} from "../types.js";
import {
  baseContinuations,
  FRONT_STOP_STEP,
  landingFacts,
  milestoneMembers,
  openTask,
  supersedingContinuation,
  unsatisfiedDeps,
} from "./shared.js";
import type { OrphanReductions, TaskReduction } from "./types.js";

/** The goal decision a completed record carries: the architect's, or the front path's stop. */
function recordedDecision(rec: StepRecord): GoalDecision | undefined {
  if (!rec.endedAt || !rec.outcome?.decision) return undefined;
  if (rec.actor === "agent" && rec.step === "architect")
    return rec.outcome.decision;
  if (rec.actor === "script" && rec.step === FRONT_STOP_STEP)
    return rec.outcome.decision;
  return undefined;
}

/** The steps every goal records before its first decision: the branch, then the classifier. */
const INGESTION_STEPS: ReadonlySet<string> = new Set(BUILTIN_INGESTION_IDS);

/** A task turn: an agent turn on a slug; kernel and boundary steps name none. */
function isAgentSlugTurn(rec: StepRecord): boolean {
  return rec.actor === "agent" && rec.slug !== undefined;
}

/**
 * Whether the iteration died inside its ingestion phase: it recorded its branch
 * or classifier step, no decision followed, and no task turn ran. A front path
 * that dispatched keeps its own iteration — the next one runs the architect — so
 * task work ends the front phase even before a decision.
 */
export function ingestionInterrupted(
  sorted: readonly StepRecord[],
  iteration: number,
): boolean {
  const inIteration = sorted.filter((rec) => rec.iteration === iteration);
  if (inIteration.some((rec) => recordedDecision(rec) !== undefined))
    return false;
  if (inIteration.some(isAgentSlugTurn)) return false;
  return inIteration.some(
    (rec) => rec.endedAt !== undefined && INGESTION_STEPS.has(rec.step),
  );
}

/** The latest numbered iteration; a quarantine rides along without numbering one. */
export function latestIteration(sorted: readonly StepRecord[]): number {
  let iteration = 0;
  for (const rec of sorted) {
    // A quarantine report rides on the current iteration but starts none: the
    // first launch's preflight quarantine must not number the first real
    // iteration as 2 or mark the launch a relaunch.
    if (rec.step !== "task-quarantine") {
      iteration = Math.max(iteration, rec.iteration);
    }
  }
  return iteration;
}

export function hasArchitectDecision(
  sorted: readonly StepRecord[],
  iteration: number,
): boolean {
  return sorted.some(
    (rec) =>
      rec.iteration === iteration &&
      rec.actor === "agent" &&
      rec.step === "architect" &&
      rec.outcome?.decision !== undefined,
  );
}

/** The configured flow, or an empty flow when the task names none. */
function flowFor(
  name: string,
  flows: Record<string, FlowDefinition>,
): FlowDefinition {
  return flows[name] ?? { steps: [] };
}

/** Reduces every task file; terminal statuses land in `statuses`. */
export function reduceTasks(
  tasks: TaskFile[],
  sorted: readonly StepRecord[],
  flows: Record<string, FlowDefinition>,
  statuses: Map<string, TaskStatus>,
): Map<string, TaskReduction> {
  const reductions = new Map<string, TaskReduction>();
  for (const task of tasks) {
    const recs = sorted.filter(
      (r) =>
        r.slug === task.slug ||
        followUpReviewDropInRecord(r, task.slug) !== undefined ||
        reviewCancels(r).some(({ slug }) => slug === task.slug),
    );
    const reduction = reduceTask(task, recs, flowFor(task.flow, flows));
    reductions.set(task.slug, reduction);
    // Terminal facts are order-independent; readiness is resolved below.
    if (reduction.terminal) statuses.set(task.slug, reduction.terminal.status);
  }
  return reductions;
}

/** The stand-in a terminal record needs when its task file is gone. */
function standinTask(slug: string): TaskFile {
  return {
    slug,
    title: slug,
    kind: "development",
    flow: "",
    deps: [],
    relatedIntentSlugs: [],
    revision: 0,
    source: "orphan terminal record",
    body: "",
  };
}

/**
 * Reductions for terminal slugs whose file is unreadable or deleted. Only
 * merged/finished/cancelled persist here; a parked slug without a file is gone
 * (its quarantine record is the report). The stand-in kind is `task`, so a
 * spike merge would read as `merged`; spike flows finish rather than merge, so
 * the default holds in practice.
 */
export function reduceOrphans(
  sorted: readonly StepRecord[],
  knownSlugs: ReadonlySet<string>,
  flows: Record<string, FlowDefinition>,
  statuses: Map<string, TaskStatus>,
): OrphanReductions {
  const slugs = new Set<string>();
  for (const rec of sorted) {
    if (rec.slug && !knownSlugs.has(rec.slug)) slugs.add(rec.slug);
  }
  const reductions = new Map<string, TaskReduction>();
  for (const slug of slugs) {
    const recs = sorted.filter((r) => r.slug === slug);
    const standin = standinTask(slug);
    const reduction = reduceTask(standin, recs, flowFor(standin.flow, flows));
    reductions.set(slug, reduction);
    const status = reduction.terminal?.status;
    if (
      status === "merged" ||
      status === "finished" ||
      status === "cancelled"
    ) {
      statuses.set(slug, status);
    }
  }
  return { slugs, reductions };
}

function optionalReductionFlags(reduction: TaskReduction): Partial<TaskState> {
  return {
    ...(reduction.resolving ? { resolving: true } : {}),
    ...(reduction.syncRetry ? { syncRetry: true } : {}),
    ...(reduction.gatesDue ? { gatesDue: true } : {}),
    ...(reduction.mergeRepair ? { mergeRepair: true } : {}),
    ...(reduction.cleanlinessRevision && !reduction.terminal
      ? { cleanlinessRevision: true }
      : {}),
    ...(reduction.emptyFixStreak !== undefined && !reduction.terminal
      ? { emptyFixStreak: reduction.emptyFixStreak }
      : {}),
  };
}

function activeHold(
  task: TaskFile,
  reduction: TaskReduction,
  terminal: boolean,
): { onHold?: string; deferred?: string } {
  if (terminal || reduction.started) return {};
  if (task.onHold !== undefined) return { onHold: task.onHold };
  if (task.deferred !== undefined) return { deferred: task.deferred };
  return {};
}

function pendingCause(
  status: TaskStatus,
  hold: { onHold?: string; deferred?: string },
  waiting: readonly string[],
): Cause | undefined {
  if (status !== "pending") return undefined;
  if (hold.onHold !== undefined)
    return makeCause("held", `on hold for the architect: ${hold.onHold}`);
  if (hold.deferred !== undefined)
    return makeCause("held", `deferred: ${hold.deferred}`);
  if (waiting.length > 0)
    return makeCause("held", `waiting on ${waiting.join(", ")}`);
  return undefined;
}

function taskStateFor(
  task: TaskFile,
  reduction: TaskReduction,
  status: TaskStatus,
  supersededBy: string | undefined,
  waiting: readonly string[],
  orderRank: number | undefined,
  hold: { onHold?: string; deferred?: string },
): TaskState {
  const terminal = reduction.terminal;
  const parkEvidence = terminal
    ? terminal.parkEvidence
    : reduction.parkEvidence;
  const heldCause =
    reduction.hold !== undefined
      ? makeCause("held", reduction.hold)
      : undefined;
  const pending = pendingCause(status, hold, waiting);
  return {
    status,
    ...(task.epic !== undefined ? { epic: task.epic } : {}),
    ...(task.order !== undefined ? { order: task.order } : {}),
    ...(orderRank !== undefined ? { orderRank } : {}),
    ...(task.milestone !== undefined ? { milestone: task.milestone } : {}),
    ...(hold.onHold !== undefined ? { onHold: hold.onHold } : {}),
    ...(hold.deferred !== undefined ? { deferred: hold.deferred } : {}),
    deps: task.deps,
    ...(task.base !== undefined ? { base: task.base } : {}),
    cause:
      terminal?.cause ??
      reduction.park ??
      reduction.finishCause ??
      heldCause ??
      pending,
    turns: reduction.turns,
    started: reduction.started,
    round: reduction.round,
    launches: reduction.launches,
    kind: task.kind,
    flow: task.flow,
    ...(task.type !== undefined ? { type: task.type } : {}),
    ...(task.promote ? { promote: true } : {}),
    ...(supersededBy !== undefined ? { supersededBy } : {}),
    phase: terminal ? "done" : reduction.phase,
    commit: terminal?.commit ?? reduction.commit,
    verdict: reduction.verdict,
    park: terminal ? undefined : reduction.park,
    ...(parkEvidence !== undefined ? { parkEvidence } : {}),
    gateFix: terminal ? undefined : reduction.gateFix,
    gateLastCall: terminal ? undefined : reduction.gateLastCall,
    settlerCalls: reduction.settlerCalls,
    pendingSignal: terminal ? undefined : reduction.pendingSignal,
    verdictEdit: reduction.verdictEdit,
    ...optionalReductionFlags(reduction),
  };
}

/** Resolves each task's status and state, and groups tasks under their epic. */
export function buildTaskStates(
  tasks: TaskFile[],
  sorted: readonly StepRecord[],
  statuses: Map<string, TaskStatus>,
  reductions: ReadonlyMap<string, TaskReduction>,
  taskStates: Record<string, TaskState>,
  epics: Record<string, EpicState>,
): void {
  const orderRanks = planOrderRanks(tasks);
  const continuations = baseContinuations(tasks);
  const milestones = milestoneMembers(tasks);
  const landings = landingFacts(sorted);
  const deferred = new Set<string>();
  for (const task of tasks) {
    if (
      activeHold(
        task,
        reductions.get(task.slug)!,
        statuses.get(task.slug) !== undefined,
      ).deferred !== undefined
    ) {
      deferred.add(task.slug);
    }
  }
  for (const task of tasks) {
    const reduction = reductions.get(task.slug)!;
    const known = statuses.get(task.slug);
    const terminal = known !== undefined;
    const hold = activeHold(task, reduction, terminal);
    const heldByReduction = reduction.hold !== undefined;
    const held =
      heldByReduction ||
      hold.onHold !== undefined ||
      hold.deferred !== undefined;
    // A started task keeps its admission: adding a milestone member re-gates
    // only unstarted dependents.
    const waiting =
      known === undefined && !held
        ? unsatisfiedDeps(
            task,
            statuses,
            continuations,
            milestones,
            reduction.started,
            deferred,
          )
        : [];
    const status: TaskStatus = heldByReduction
      ? "pending"
      : (known ?? (held || waiting.length > 0 ? "pending" : "ready"));
    statuses.set(task.slug, status);
    taskStates[task.slug] = taskStateFor(
      task,
      reduction,
      status,
      supersedingContinuation(task.slug, landings, statuses, continuations),
      waiting,
      task.order === undefined ? undefined : orderRanks.get(task.order),
      hold,
    );
    if (task.epic !== undefined) {
      const group = epics[task.epic] ?? { tasks: [], done: false };
      group.tasks.push(task.slug);
      epics[task.epic] = group;
    }
  }
}

/** Keeps the terminal state of a slug whose task file is gone. */
export function addOrphanTaskStates(
  orphans: OrphanReductions,
  taskStates: Record<string, TaskState>,
): void {
  for (const slug of [...orphans.slugs].sort()) {
    const reduction = orphans.reductions.get(slug)!;
    const terminal = reduction.terminal;
    if (
      terminal?.status !== "merged" &&
      terminal?.status !== "finished" &&
      terminal?.status !== "cancelled"
    ) {
      continue;
    }
    taskStates[slug] = {
      status: terminal.status,
      cause: terminal.cause,
      turns: reduction.turns,
      started: reduction.started,
      round: reduction.round,
      launches: reduction.launches,
      kind: "development",
      flow: "",
      phase: "done",
      commit: terminal.commit,
      verdict: reduction.verdict,
      park: undefined,
      gateFix: undefined,
      gateLastCall: undefined,
    };
  }
}

/** The epic's own architect owns its decision. */
export function applySubarchitectDecisions(
  sorted: readonly StepRecord[],
  epics: Record<string, EpicState>,
): void {
  for (const rec of sorted) {
    if (rec.step !== "subarchitect" || !rec.architect || !rec.endedAt) continue;
    const decision = rec.outcome?.decision;
    if (!decision) continue;
    const epic = epics[rec.architect] ?? { tasks: [], done: false };
    epic.decision = decision;
    epics[rec.architect] = epic;
  }
}

/** `done` also waits for every task in the epic to land; a retired park already has. */
export function closeEpics(
  epics: Record<string, EpicState>,
  taskStates: Readonly<Record<string, TaskState>>,
): void {
  for (const epic of Object.values(epics)) {
    epic.done =
      (epic.decision === undefined || epic.decision === "done") &&
      !epic.tasks.some((slug) => {
        const state = taskStates[slug];
        return openTask(state) && state?.deferred === undefined;
      });
  }
}

/** The goal decision the records settle on, latest last. */
export function settleGoal(
  sorted: readonly StepRecord[],
  epics: Record<string, EpicState>,
): GoalStatus {
  let goal: GoalStatus = "active";
  for (const rec of sorted) {
    const decision = recordedDecision(rec);
    if (!decision) continue;
    // Done sees open epics only: a done recorded while one is open is refused,
    // so the next boundary lets the epic's architect close it. Debt is the
    // architect's to own — the kernel never drops a done over it; the summary
    // lists what remains open, a task on hold included: he has decided that
    // the goal stands without it.
    if (decision === "done") {
      if (Object.values(epics).some((epic) => !epic.done)) continue;
      goal = "done";
    } else if (decision === "blocked") {
      goal = "blocked";
    } else {
      goal = "active";
    }
  }
  return goal;
}
