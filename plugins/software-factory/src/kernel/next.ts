import { orderRankFor, planOrderRanks } from "../core/lease-priority.js";
import { makeCause } from "./cause.js";
import { CICD_REPAIR_TYPE } from "./cicd-repair-types.js";
import { milestoneMembers } from "./derive/shared.js";
import { DEV_PIPELINE_RUNNING_KEY } from "./dev-cicd-types.js";
import { startsAuthorTurn } from "./dev-gating.js";
import { flowStepById, targetOnlySteps } from "./flow-steps.js";
import { stoppedTaskSettlerStep } from "./pending-signal.js";
import { agentSteps } from "./review.js";
import { baseFinding, taskStatuses } from "./tasks.js";
import type {
  Action,
  Cause,
  FlowDefinition,
  Limits,
  State,
  TaskState,
} from "./types.js";

function park(slug: string, cause: Cause): Action {
  return { kind: "park", slug, cause };
}

function isTerminalStatus(task: TaskState): boolean {
  return (
    task.status === "merged" ||
    task.status === "finished" ||
    task.status === "parked" ||
    task.status === "cancelled"
  );
}

function phaseAction(task: TaskState, slug: string): Action | undefined {
  if (task.phase === "checks") return { kind: "checks", slug };
  if (task.phase === "merge") return { kind: "merge", slug };
  if (task.phase === "finish")
    return {
      kind: "finish",
      slug,
      ...(task.cause !== undefined ? { cause: task.cause } : {}),
    };
  if (task.phase === "done" || task.phase === "parked")
    return park(
      slug,
      makeCause("stuck", `no next action for phase "${task.phase}"`),
    );
  return undefined;
}

function agentStepAction(
  task: TaskState,
  slug: string,
  flow: FlowDefinition,
): Action {
  const step = flowStepById(flow, task.phase);
  if (!step)
    return park(
      slug,
      makeCause("stuck", `flow "${task.flow}" has no step "${task.phase}"`),
    );
  // A spent round bound raises a signal in derive, never a park here: the
  // settler owns the limit.
  return { kind: "step", slug, step: step.id, round: task.round };
}

function readyTaskAction(
  task: TaskState,
  slug: string,
  limits: Limits,
): Action {
  if (task.park) return park(slug, task.park);
  const flow = limits.flows[task.flow];
  if (!flow)
    return park(
      slug,
      makeCause("stuck", `flow "${task.flow}" is not configured`),
    );
  if (task.pendingSignal)
    return {
      kind: "step",
      slug,
      step: stoppedTaskSettlerStep(flow).id,
      round: task.round,
    };
  return phaseAction(task, slug) ?? agentStepAction(task, slug, flow);
}

/**
 * Pending dependents per task: work still waiting on that task to land. A
 * ready or landed dependent is no longer blocked, so only pending counts.
 * A milestone dep credits each member task.
 */
function blockedDependents(tasks: State["tasks"]): Map<string, number> {
  const members = milestoneMembers(
    Object.entries(tasks).map(([slug, task]) => ({
      slug,
      milestone: task.milestone,
    })),
  );
  const counts = new Map<string, number>();
  for (const task of Object.values(tasks)) {
    if (task.status !== "pending") continue;
    for (const dep of task.deps ?? []) {
      if (tasks[dep] !== undefined) {
        counts.set(dep, (counts.get(dep) ?? 0) + 1);
      } else {
        for (const member of members.get(dep) ?? []) {
          counts.set(member, (counts.get(member) ?? 0) + 1);
        }
      }
    }
  }
  return counts;
}

type MergeSideTask = Pick<
  TaskState,
  "started" | "phase" | "gateFix" | "pendingSignal" | "base" | "resolving"
>;

/**
 * Merge-side work: the next action lands, resolves or repairs a branch that
 * already exists instead of opening a fresh development turn. Started work
 * owns a branch already — a fix round, review, checks, a merge step, conflict
 * resolution, a gate-failure rerun or a settler unblock — and an unstarted
 * `base:` task is a park continuation once its base task is actually parked.
 * Without `tasks`, an unstarted `base:` task counts as merge-side work.
 */
function isMergeSideWork(task: MergeSideTask, tasks?: State["tasks"]): boolean {
  if (task.started === true) return true;
  if (
    task.phase === "merge" ||
    task.resolving === true ||
    task.gateFix === true ||
    task.pendingSignal !== undefined
  ) {
    return true;
  }
  if (task.base === undefined) return false;
  return tasks === undefined ? true : tasks[task.base]?.status === "parked";
}

function mergeSide(task: TaskState, tasks: State["tasks"]): boolean {
  return isMergeSideWork(task, tasks);
}

/**
 * How deep a started task is in its flow: the agent-step index, so a review
 * turn outranks QA and QA outranks implement. Script phases past the agent
 * sequence sort deeper still — a settler unblock, then landing work (merge,
 * conflict resolve, spike finish) — while `checks` (productive work done,
 * gates pending) reads as deep as the first step. Terminal and unknown phases
 * sort below every step; they park rather than dispatch.
 */
function flowDepth(
  task: Pick<TaskState, "flow" | "phase">,
  flows: Record<string, FlowDefinition>,
): number {
  const flow = flows[task.flow];
  const steps = agentSteps(flow ?? { steps: [] });
  const at = steps.findIndex((step) => step.id === task.phase);
  if (at >= 0) return at;
  if (task.phase === "checks") return 0;
  if (flow && task.phase === stoppedTaskSettlerStep(flow).id) {
    return steps.length;
  }
  if (
    task.phase === "merge" ||
    task.phase === "finish" ||
    (flow !== undefined &&
      targetOnlySteps(flow).some((step) => step.id === task.phase))
  ) {
    return steps.length + 1;
  }
  return -1;
}

/** Priority bands for lease scheduling: lower values take a lease first. */
export const REPAIR_LEASE_PRIORITY = -1_000_000_000_000;
export const TESTER_LEASE_PRIORITY = 1_000_000_000;
/** Goal-wide merge and repair work (goal head, infra): past every task flow, under CI/CD repair. */
export const MERGE_LEASE_PRIORITY = -100;
const STARTED_LEASE_BASE = -2;
const MERGE_SIDE_LEASE_BASE = -1.5;
const PLAN_LEASE_BASE = -0.5;
const ORDER_WIDTH = 0.25;
const DEPTH_STEP = 1;

/**
 * Order offset within a lease-priority band, scaled by `ORDER_WIDTH` so
 * explicit plan orders sort earlier than missing ones without crossing bands.
 * With `tasks`, rank the order against their plan orders; otherwise use the
 * task's stored `orderRank`, falling back to ranking its order alone.
 */
function orderOffset(
  task: Pick<TaskState, "order" | "orderRank">,
  tasks?: State["tasks"],
): number {
  const ranks = planOrderRanks(tasks ? Object.values(tasks) : [task]);
  const rank = tasks
    ? orderRankFor(task.order, ranks)
    : (task.orderRank ?? orderRankFor(task.order, ranks));
  return ORDER_WIDTH * rank;
}

/**
 * Scalar lease priority for a task: lower numbers take a lease first. Bands,
 * highest priority first, are CI/CD repair (`REPAIR_LEASE_PRIORITY`), started
 * work (`STARTED_LEASE_BASE`, minus `DEPTH_STEP` per step of flow depth),
 * merge-side unstarted work (`MERGE_SIDE_LEASE_BASE`), planned work
 * (`PLAN_LEASE_BASE`), and tester work (`TESTER_LEASE_PRIORITY`). Each band
 * adds `orderOffset(task, tasks)`, the task's plan-order rank scaled by
 * `ORDER_WIDTH` so explicit orders sort earlier than missing ones without
 * crossing bands; negative flow depths clamp to zero. When `tasks` is passed,
 * the rank uses its plan orders, otherwise `task.orderRank` is used with a
 * fallback to the task's own order. `tasks` also resolves whether an
 * unstarted `base:` task's base is parked; when omitted, such a task counts as
 * merge-side.
 */
export function taskLeasePriority(
  task: Pick<
    TaskState,
    | "type"
    | "started"
    | "phase"
    | "flow"
    | "order"
    | "orderRank"
    | "base"
    | "gateFix"
    | "pendingSignal"
  >,
  flows: Record<string, FlowDefinition>,
  tasks?: State["tasks"],
): number {
  const offset = orderOffset(task, tasks);
  if (task.type === CICD_REPAIR_TYPE) return REPAIR_LEASE_PRIORITY;
  if (task.started === true) {
    return (
      STARTED_LEASE_BASE -
      DEPTH_STEP * Math.max(0, flowDepth(task, flows)) +
      offset
    );
  }
  if (isMergeSideWork(task, tasks)) {
    return MERGE_SIDE_LEASE_BASE + offset;
  }
  return PLAN_LEASE_BASE + offset;
}

/**
 * Epics with a started task — a merged task counts, since landing implies a
 * turn ran — so unstarted work joins an epic already in flight before opening
 * a fresh one.
 */
function startedEpics(tasks: State["tasks"]): Set<string> {
  const epics = new Set<string>();
  for (const task of Object.values(tasks)) {
    if (task.epic !== undefined && task.started === true) epics.add(task.epic);
  }
  return epics;
}

/** CI/CD repair first, blocking normal merges. */
function compareRepair(a: TaskState, b: TaskState): number {
  const repairA = a.type === CICD_REPAIR_TYPE;
  const repairB = b.type === CICD_REPAIR_TYPE;
  if (repairA === repairB) return 0;
  return repairA ? -1 : 1;
}

/**
 * Merge-side work first, so no new branch opens while an existing one still
 * needs landing.
 */
function compareMergeSide(
  a: TaskState,
  b: TaskState,
  tasks: State["tasks"],
): number {
  const mergeA = mergeSide(a, tasks);
  const mergeB = mergeSide(b, tasks);
  if (mergeA === mergeB) return 0;
  return mergeA ? -1 : 1;
}

/** True when the task's epic already has a started task. */
function inStartedEpic(task: TaskState, started: ReadonlySet<string>): boolean {
  return task.epic !== undefined && started.has(task.epic);
}

/**
 * Plan start order: lower numbers start first, and tasks with an explicit
 * `order` start before tasks without one.
 */
function compareOrder(a: TaskState, b: TaskState): number {
  const orderA = a.order;
  const orderB = b.order;
  if (orderA === orderB) return 0;
  if (orderA === undefined) return 1;
  if (orderB === undefined) return -1;
  return orderA - orderB;
}

/**
 * Started work before new work; deeper in the flow first among started.
 */
function compareStarted(
  ta: TaskState,
  tb: TaskState,
  flows: Record<string, FlowDefinition>,
): number {
  const startedA = ta.started === true;
  const startedB = tb.started === true;
  if (startedA !== startedB) return startedA ? -1 : 1;
  if (startedA) return flowDepth(tb, flows) - flowDepth(ta, flows);
  return 0;
}

/**
 * Among unstarted work, a task of a started epic goes before a fresh epic's,
 * then the task opening the most pending dependents.
 */
function compareUnstartedPreferences(
  a: string,
  b: string,
  ta: TaskState,
  tb: TaskState,
  unblocks: ReadonlyMap<string, number>,
  started: ReadonlySet<string>,
): number {
  if (ta.started === true || tb.started === true) return 0;
  const epicA = inStartedEpic(ta, started);
  const epicB = inStartedEpic(tb, started);
  if (epicA !== epicB) return epicA ? -1 : 1;
  return (unblocks.get(b) ?? 0) - (unblocks.get(a) ?? 0);
}

/**
 * CI/CD repair first, blocking normal merges; then merge-side work, so no new
 * branch opens while an existing one still needs landing; then started work
 * finishes before new work starts from a tip its own merge will move, deeper
 * in the flow first; then the task's explicit `order` across epics; then,
 * among unstarted work, a task of a started epic before a fresh epic's, then
 * the task opening the most pending dependents; finally slug order.
 */
function priority(
  a: string,
  b: string,
  tasks: State["tasks"],
  unblocks: ReadonlyMap<string, number>,
  flows: Record<string, FlowDefinition>,
  started: ReadonlySet<string>,
): number {
  const ta = tasks[a]!;
  const tb = tasks[b]!;
  return (
    compareRepair(ta, tb) ||
    compareMergeSide(ta, tb, tasks) ||
    compareStarted(ta, tb, flows) ||
    compareOrder(ta, tb) ||
    compareUnstartedPreferences(a, b, ta, tb, unblocks, started) ||
    (a < b ? -1 : a > b ? 1 : 0)
  );
}

/**
 * Pure dispatch decision. Actions order a CI/CD repair first, then merge-side
 * work, so a fresh implement turn opens only when none is dispatchable, then
 * started work first and deeper in the flow first, then the task's explicit
 * `order` across epics, and finally, among unstarted work, a task of a started
 * epic before the task unblocking the most dependents; the dispatcher admits
 * them against semaphores and drain limits and re-derives after every record.
 * `running` guards against dispatching a task twice.
 */
export function next(
  state: State,
  limits: Limits,
  running: ReadonlySet<string>,
): Action[] {
  if (state.terminal) {
    return [{ kind: "exit", reason: `goal ${state.goal}` }];
  }
  const actions: Action[] = [];
  if (
    state.cicdConcern &&
    state.cicdConcern.pipelineSeq === undefined &&
    !running.has(DEV_PIPELINE_RUNNING_KEY)
  ) {
    actions.push({
      kind: "dev-pipeline",
      slug: state.cicdConcern.slug,
      concernSeq: state.cicdConcern.concernSeq,
    });
  }
  const unblocks = blockedDependents(state.tasks);
  const started = startedEpics(state.tasks);
  const ready = Object.keys(state.tasks).filter((slug) => {
    if (running.has(slug)) return false;
    const task = state.tasks[slug]!;
    return !isTerminalStatus(task) && task.status === "ready";
  });
  ready.sort((a, b) =>
    priority(a, b, state.tasks, unblocks, limits.flows, started),
  );
  const statuses = taskStatuses(state);
  const known = new Set(Object.keys(state.tasks));
  // Dispatch reuses the task-graph eligibility (including on resume): refuse
  // step/checks/merge for a continuation whose base is missing, cancelled,
  // landed or otherwise not parked. The boundary PM ladder repairs the graph
  // finding, and independent ready work is unaffected.
  actions.push(
    ...ready
      .map((slug) => ({
        slug,
        action: readyTaskAction(state.tasks[slug]!, slug, limits),
      }))
      .filter(
        ({ slug, action }) =>
          action.kind === "park" ||
          action.kind === "finish" ||
          baseFinding(slug, state.tasks[slug]!.base, known, statuses) ===
            undefined,
      )
      .filter(({ slug, action }) => {
        const task = state.tasks[slug]!;
        if (
          state.cicdConcern !== undefined &&
          state.cicdConcern.blocking !== false &&
          task.type !== CICD_REPAIR_TYPE &&
          task.kind !== "spike" &&
          startsAuthorTurn(task, action, limits.flows)
        ) {
          return false;
        }
        return true;
      })
      .map(({ action }) => action),
  );
  if (actions.length > 0) return actions;
  if (running.size > 0) return [];
  return [{ kind: "boundary" }];
}
