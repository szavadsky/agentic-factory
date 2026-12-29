/** The steward wave entry point. */

import { AcquireAborted } from "../../core/semaphores.js";
import { isOutageFault } from "../../harness/fallback.js";
import type { SessionRef } from "../../harness/types.js";
import { derive } from "../derive.js";
import { revisionStart } from "../derive-task-facts.js";
import { parkTask, taskMeta } from "../flow-meta.js";
import { judgeGoalHead } from "../integrate.js";
import { parallelArchitectFlows } from "../parallel-flows.js";
import { hasStopFile } from "../launch-bounds.js";
import { waitForOutageRetry } from "../outage-retry.js";
import type { KernelRuntime, StepRecord, TaskFile } from "../types.js";
import type {
  StewardCandidate,
  StewardDead,
  StewardOptions,
  StewardResult,
} from "./types.js";
import {
  attemptedThisWave,
  candidatesSpanEpics,
  keptLandLeft,
  skipStewardWave,
  stewardCandidate,
  stewardCandidateState,
  stewardCandidates,
  stewardParks,
} from "./candidates.js";
import { baseConflictsOnOtherEpicWork } from "./cross-epic.js";

/**
 * Steward-merge launch step: every conflict the wave left parked, including a
 * base conflict the branch could not take in and one the flow could not hand
 * to its resolve turn, is attempted once by a model turn in its own worktree
 * (compacted at settle), then the merge queue lands it with gates; failures
 * hold the task and leave an architect pointer (status, worktree, branch) as a
 * forwarded concern. A gates park is a candidate only when gate evidence says
 * the red is still there: the goal head is gated (or the run that already
 * judged its tree reused) and a red-after-merge candidate repairs it. A
 * candidate whose leg stops on infra is reported as dead and the remaining
 * candidates still run; only a frozen slug (its bounded re-dispatches spent, or
 * a fatal cause) is left for the next launch. Unmerged tasks relaunch via
 * continuations on the new head through the existing `base:` path.
 */
export async function runSteward(
  runtime: KernelRuntime,
  iteration: number,
  opts: StewardOptions = {},
): Promise<StewardResult> {
  try {
    return await runStewardWave(runtime, iteration, opts);
  } catch (error) {
    // The launch's abort ended a goal-head gate: nothing was judged.
    if (!(error instanceof AcquireAborted)) throw error;
    return {
      ...cancelledResult([], [], [], []),
      crossEpic: false,
      headStillRed: false,
    };
  }
}

async function runStewardWave(
  runtime: KernelRuntime,
  iteration: number,
  opts: StewardOptions = {},
): Promise<StewardResult> {
  const view = await stewardView(runtime, iteration, opts.frozen);
  const { tasks, records, state, frozen } = view;
  // A turn that stopped on infra is not an attempt: its slug gets the
  // task-turn backoff, so a later wave retries it instead of skipping it.
  const attempted = attemptedThisWave(records, iteration);
  // A kept branch the wave-end kept-land could not land is the steward's: the
  // merge cause names the repair, and kept-land will not retry before the next
  // boundary.
  const keptLeft = keptLandLeft(records, iteration);
  const parks = stewardParks(tasks, state, attempted, frozen, keptLeft);
  if (parks.length === 0)
    return await skipStewardWave(runtime, records, iteration);
  // A gates park needs the head's own verdict before it can be a candidate:
  // the gates run once per head tree, and a tree already judged reuses its run.
  const goalHead = parks.some((park) => park.kind === "gates")
    ? await judgeGoalHead(runtime, iteration, records)
    : undefined;
  const candidates = stewardCandidates(
    tasks,
    state,
    attempted,
    frozen,
    records,
    runtime.store,
    goalHead,
    keptLeft,
  );
  if (candidates.length === 0) {
    // No candidate still means the head can be red: kept-land may own every
    // gates tip, and the goal gate must still see the head's own verdict.
    const skipped = await skipStewardWave(runtime, records, iteration);
    return {
      ...skipped,
      headStillRed: goalHead !== undefined && goalHead.red.length > 0,
    };
  }
  const result = await runStewardCandidates(
    runtime,
    tasks,
    candidates,
    iteration,
  );
  const unmerged = candidates.filter((candidate) =>
    result.unmerged.includes(candidate.slug),
  );
  const crossEpic =
    candidatesSpanEpics(tasks, unmerged) ||
    (parallelArchitectFlows(runtime) &&
      (await baseConflictsOnOtherEpicWork(runtime, tasks, state, unmerged)));
  const headStillRed =
    parallelArchitectFlows(runtime) &&
    result.cancelled !== true &&
    goalHead !== undefined &&
    goalHead.red.length > 0 &&
    result.unmerged.length > 0
      ? await goalHeadStillRed(runtime, iteration)
      : false;
  return { ...result, crossEpic, headStillRed };
}

/** Whether the head the wave left is still red: a failed repair does not clear it. */
async function goalHeadStillRed(
  runtime: KernelRuntime,
  iteration: number,
): Promise<boolean> {
  const judged = await judgeGoalHead(
    runtime,
    iteration,
    await runtime.store.listRecords(),
  );
  return judged !== undefined && judged.red.length > 0;
}

/** The wave's own outcome before the goal-wide span is judged. */
type StewardWave = Omit<StewardResult, "crossEpic" | "headStillRed">;

/**
 * Runs one candidate's steward leg: an outage leg waits and retries the same
 * candidate; the abort between attempts already ran inside the failed attempt.
 */
async function attemptStewardCandidate(
  runtime: KernelRuntime,
  task: TaskFile,
  candidate: StewardCandidate,
  iteration: number,
  session: SessionRef | undefined,
): Promise<{
  outcome: Awaited<ReturnType<typeof stewardCandidate>>;
  session: SessionRef | undefined;
}> {
  for (;;) {
    const freshNow = await runtime.store.listRecords();
    const stateNow = await stewardCandidateState(
      runtime,
      freshNow,
      candidate.slug,
    );
    const outcome = await stewardCandidate(
      runtime,
      task,
      freshNow,
      iteration,
      stateNow,
      session,
      candidate,
    );
    if (outcome.session) session = outcome.session;
    if (
      outcome.kind === "dead" &&
      isOutageFault(outcome.dead.cause, outcome.dead.details) &&
      (await waitForOutageRetry(runtime))
    )
      continue;
    return { outcome, session };
  }
}

/** Runs the candidates through the steward in slug order, sharing one session. */
async function runStewardCandidates(
  runtime: KernelRuntime,
  tasks: readonly TaskFile[],
  candidates: readonly StewardCandidate[],
  iteration: number,
): Promise<StewardWave> {
  const attemptedSlugs: string[] = [];
  const landed: string[] = [];
  const unmerged: string[] = [];
  const dead: StewardDead[] = [];
  let session: SessionRef | undefined;

  for (const candidate of candidates) {
    if (hasStopFile(runtime)) {
      return cancelledResult(attemptedSlugs, landed, unmerged, dead);
    }
    const slug = candidate.slug;
    const task = tasks.find((t) => t.slug === slug)!;
    attemptedSlugs.push(slug);
    const attempt = await attemptStewardCandidate(
      runtime,
      task,
      candidate,
      iteration,
      session,
    );
    session = attempt.session;
    const outcome = attempt.outcome;
    if (outcome.kind === "cancelled")
      return cancelledResult(attemptedSlugs, landed, unmerged, dead);
    if (outcome.kind === "dead") dead.push(outcome.dead);
    else if (outcome.kind === "landed") landed.push(slug);
    else unmerged.push(slug);
  }

  return {
    skipped: false,
    attempted: attemptedSlugs,
    landed,
    unmerged,
    dead,
  };
}

/** The wave interrupted by a cancelled steward leg. */
function cancelledResult(
  attempted: string[],
  landed: string[],
  unmerged: string[],
  dead: StewardDead[],
): StewardWave {
  return {
    skipped: false,
    attempted,
    landed,
    unmerged,
    dead,
    cancelled: true,
  };
}

/**
 * The wave-end steward's view. A conflict the wave could not hand to its
 * in-flow resolve turn parks first, so the candidate query sees it; a slug
 * frozen by the fault that blocked its resolve turn is a candidate this
 * wave, since the steward turn is not the faulted dispatch.
 */
async function stewardView(
  runtime: KernelRuntime,
  iteration: number,
  frozenSlugs: ReadonlySet<string> | undefined,
): Promise<{
  tasks: TaskFile[];
  records: StepRecord[];
  state: ReturnType<typeof derive>;
  frozen: Set<string>;
}> {
  const tasks = await runtime.store.listTasks();
  const records = await runtime.store.listRecords();
  const state = derive(tasks, records, runtime.configs.process.flows, runtime);
  const parked = await parkUnresolvedConflicts(
    runtime,
    tasks,
    records,
    state,
    iteration,
  );
  const fresh = parked.size > 0 ? await runtime.store.listRecords() : records;
  const settled =
    parked.size > 0
      ? derive(tasks, fresh, runtime.configs.process.flows, runtime)
      : state;
  return {
    tasks,
    records: fresh,
    state: settled,
    frozen: new Set(
      [...(frozenSlugs ?? [])].filter((slug) => !parked.has(slug)),
    ),
  };
}

/**
 * A conflict the wave could not hand to its in-flow resolve turn: the flow
 * has the step but nothing admitted it, so the task reduced to the resolve
 * phase and every later wave would propose the same turn again. Parks it with
 * the merge's conflict cause.
 */
async function parkUnresolvedConflicts(
  runtime: KernelRuntime,
  tasks: TaskFile[],
  records: StepRecord[],
  state: ReturnType<typeof derive>,
  iteration: number,
): Promise<Set<string>> {
  const parked = new Set<string>();
  for (const task of tasks) {
    const s = state.tasks[task.slug];
    if (s?.status !== "ready" || s.phase !== "resolve") continue;
    const own = records.filter((r) => r.slug === task.slug);
    const merge = own
      .slice(revisionStart(task.revision, own))
      .findLast((r) => r.step === "merge");
    const cause = merge?.cause;
    if (cause?.kind !== "conflict") continue;
    await parkTask(runtime, taskMeta(task, s, iteration), cause, {
      step: "merge",
      ...(merge?.seq ? { seq: merge.seq } : {}),
      ...(s.commit ? { commit: s.commit } : {}),
    });
    parked.add(task.slug);
  }
  return parked;
}
