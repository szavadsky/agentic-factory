/**
 * The boundary's consult gate: the expensive architect consult runs only when
 * dispatchable ready plan work cannot simply proceed. A forced consult reason,
 * a plan-check routing to the architect, a missing plan, no dispatchable ready
 * work, or remaining work blocked on the architect keeps the consult.
 * Pending work held by a steer or concern waits behind the dispatchable
 * ready queue, so ready work drains first. Otherwise the
 * iteration resumes dispatch without invoking the architecture flow.
 */
import type { ConsultContext } from "./boundary-types.js";
import { activeEpics, pendingCall } from "./architect-call.js";
import { unresolvedConcernIds } from "./concern-unresolved.js";
import { openConcernIds } from "./context-pack/misc.js";
import { baseContinuations, milestoneMembers } from "./derive/shared.js";
import { openTask } from "./derive.js";
import {
  allowedWhileGated,
  gatingCicdConcerns,
  phaseStartsAuthorTurn,
} from "./dev-gating.js";
import { activeHolds } from "./dispatch-holds.js";
import { taskTypeBlocked } from "./infra-handling.js";
import { type Hold, readHolds, scanInbox } from "./mailbox.js";
import { baseFinding, taskStatuses } from "./tasks.js";
import type { TaskFile, TaskState } from "./types.js";

/** The gate's decision and the cause that names why it consulted or skipped. */
interface GateDecision {
  consult: boolean;
  cause: string;
}

function consult(cause: string): GateDecision {
  return { consult: true, cause };
}

function skip(cause: string): GateDecision {
  return { consult: false, cause };
}

/** Holds decide nothing when unreadable: the gate consults instead of skipping blindly. */
async function readGateHolds(
  context: ConsultContext,
): Promise<Hold[] | undefined> {
  try {
    return (
      await readHolds(context.runtime.store, {
        knownSlugs: context.tasks.map((task) => task.slug),
      })
    ).holds;
  } catch {
    return undefined;
  }
}

type HeldTest = (slug: string, task: TaskState) => boolean;

/**
 * Whether the work's dependencies can still resolve through normal dispatch:
 * landed slugs resolve, ready/running slugs resolve unless held or type-blocked,
 * pending slugs resolve when every dependency does, milestone slugs resolve
 * when every non-cancelled, non-deferred member resolves and at least one
 * member resolves (a cancelled member counts only if it resolves, and a
 * deferred member is skipped like a cancelled one: it neither counts as
 * resolved nor blocks), deferred slugs do not resolve, and parked/cancelled
 * slugs resolve through a live or landed continuation.
 */
function dependencyResolver(context: ConsultContext) {
  const { runtime, state } = context;
  const taskFiles = new Map(context.tasks.map((task) => [task.slug, task]));
  const continuations = baseContinuations(context.tasks);
  const milestones = milestoneMembers(context.tasks);

  const blockedByType = (slug: string): boolean => {
    const file = taskFiles.get(slug);
    return file !== undefined && taskTypeBlocked(runtime, file);
  };

  function resolvesMilestone(
    slug: string,
    visiting: ReadonlySet<string>,
    held: HeldTest,
  ): boolean {
    const members = milestones.get(slug);
    if (members === undefined) return false;
    let anyResolved = false;
    for (const member of members) {
      if (state.tasks[member]?.deferred !== undefined) continue;
      const resolved = resolvesWith(member, visiting, held);
      if (resolved) anyResolved = true;
      if (state.tasks[member]?.status !== "cancelled" && !resolved)
        return false;
    }
    return anyResolved;
  }

  function resolvesPending(
    slug: string,
    visiting: ReadonlySet<string>,
    held: HeldTest,
  ): boolean {
    const file = taskFiles.get(slug);
    if (file === undefined) return false;
    return file.deps.every((dep) => resolvesWith(dep, visiting, held));
  }

  function resolvesContinuation(
    slug: string,
    visiting: ReadonlySet<string>,
    held: HeldTest,
  ): boolean {
    return (continuations.get(slug) ?? []).some((child) =>
      resolvesWith(child, visiting, held),
    );
  }

  function resolvesWith(
    slug: string,
    visiting: ReadonlySet<string>,
    held: HeldTest,
  ): boolean {
    if (visiting.has(slug)) return false;
    const next = new Set(visiting).add(slug);
    const task = state.tasks[slug];
    if (task === undefined) return resolvesMilestone(slug, next, held);
    if (task.status === "merged" || task.status === "finished") return true;
    if (task.deferred !== undefined) return false;
    if (held(slug, task) || blockedByType(slug)) return false;
    if (task.status === "ready" || task.status === "running") return true;
    if (task.status === "pending") return resolvesPending(slug, next, held);
    if (task.status === "parked" || task.status === "cancelled")
      return resolvesContinuation(slug, next, held);
    return false;
  }

  return {
    blockedByType,
    satisfiesWith: (task: TaskFile, held: HeldTest): boolean =>
      task.deps.every((dep) => resolvesWith(dep, new Set([task.slug]), held)),
  };
}

async function readyWork(context: ConsultContext) {
  const { runtime, state } = context;
  const holds = await readGateHolds(context);
  if (holds === undefined) return undefined;
  const pendingSteerIds = new Set(
    (await scanInbox(runtime.store, { settleMs: 0 })).map((steer) => steer.id),
  );
  const flows = context.runtime.configs.process.flows;
  const openConcerns = openConcernIds(
    context.records,
    context.tasks,
    holds,
    flows,
  );
  const active = activeHolds(
    holds,
    pendingSteerIds,
    openConcerns,
    unresolvedConcernIds(context.records, context.tasks, holds, flows),
    gatingCicdConcerns(context.records),
  );
  const taskFiles = new Map(context.tasks.map((task) => [task.slug, task]));
  // Gates block only tasks whose next phase is an author turn and that are not
  // allowed while gated; configured process flows tell which phase is next.
  const devBlocked = (slug: string): boolean => {
    const file = taskFiles.get(slug);
    const task = state.tasks[slug];
    if (file === undefined || task === undefined) return false;
    return (
      phaseStartsAuthorTurn(task, context.runtime.configs.process.flows) &&
      !allowedWhileGated(file, active.gates)
    );
  };
  const held: HeldTest = (slug, task) =>
    task.started !== true &&
    (active.goal !== undefined || active.slugs.has(slug));
  const dependencies = dependencyResolver(context);
  const open = Object.entries(state.tasks).filter(
    ([, task]) => openTask(task) && task.deferred === undefined,
  );
  const ready = open.filter(([, task]) => task.status === "ready");
  // A ready task whose file's base raises a finding is not dispatchable
  // (dispatch would refuse it), so the gate consults instead of skipping into
  // a dispatch that cannot start it and the PM stage repairs the finding.
  const knownSlugs = new Set<string>(taskFiles.keys());
  const statuses = taskStatuses(state);
  const readyDispatchable = ready.filter(([slug, task]) => {
    const file = taskFiles.get(slug);
    return (
      !held(slug, task) &&
      !devBlocked(slug) &&
      !(file !== undefined && dependencies.blockedByType(slug)) &&
      !(
        file !== undefined &&
        baseFinding(slug, file.base, knownSlugs, statuses) !== undefined
      )
    );
  });
  return { readyDispatchable, open, dependencies, taskFiles };
}

export async function dagExhausted(context: ConsultContext): Promise<boolean> {
  return (await readyWork(context))?.readyDispatchable.length === 0;
}

/**
 * The gate's one decision over the boundary's prepared context and the
 * tech lead's routing signal.
 */
export async function boundaryGate(
  context: ConsultContext,
  opts: { techLeadRouted: boolean },
): Promise<GateDecision> {
  const { runtime, opts: boundaryOpts } = context;
  if (boundaryOpts.relaunch) return consult("relaunch");
  if ((boundaryOpts.drainedEpics?.length ?? 0) > 0)
    return consult("drained epic escalation");
  if (context.steers.some((steer) => steer.urgent))
    return consult("urgent steer");
  if (pendingCall(context.records, activeEpics(context.state)))
    return consult("architect call pending");
  if (opts.techLeadRouted)
    return consult("the tech lead routed to the architect");
  if (!(await runtime.store.plans.exists())) return consult("no plan exists");
  if (context.forArchitect.length > 0 || context.forEpicArchitect.size > 0)
    return consult("a pending steer awaits the architect");

  const work = await readyWork(context);
  if (!work) return consult("holds unreadable; consult not skipped");
  const { readyDispatchable, open, dependencies, taskFiles } = work;
  if (readyDispatchable.length === 0)
    return consult("no dispatchable ready plan work remains");

  const pending = open.filter(([, task]) => task.status === "pending");
  if (pending.length === 0) {
    // Eligibility is judged here: dispatchable ready work (guaranteed
    // non-empty above) proceeds without a consult in every plan-check budget
    // state; plan-check budget accounting never decides it. The next boundary
    // consults genuinely once no dispatchable ready work remains.
    return skip(
      "dispatchable ready plan work remains with no pending work behind it; consult skipped, dispatch resumes",
    );
  }

  // Held pending work stays productive: the ready queue drains first, and the
  // no-ready consult above takes over once it is exhausted.
  const noHold: HeldTest = () => false;
  const productivePending = pending.filter(([slug]) => {
    const file = taskFiles.get(slug);
    if (file === undefined) return false;
    if (dependencies.blockedByType(slug)) return false;
    return dependencies.satisfiesWith(file, noHold);
  });
  if (productivePending.length === 0)
    return consult("all remaining open work is blocked on the architect");

  return skip(
    "dispatchable ready plan work and productive pending work exist; consult skipped, dispatch resumes",
  );
}
