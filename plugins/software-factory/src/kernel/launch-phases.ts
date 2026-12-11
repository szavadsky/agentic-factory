/**
 * One iteration's phases: prepare the resume, repair a problematic one, run
 * the front or resume front, the boundary turn, dispatch, the front-path stop
 * and the iteration facts that decide whether the launch continues.
 */
import { runBoundary } from "./boundary.js";
import { formatCause, infraCause, makeCause } from "./cause.js";
import { derive, hasArchitectDecision } from "./derive.js";
import { recordEpicDrains, recordedEpicDrains } from "./epic-drain-roster.js";
import { postLaunchDigest } from "./digest.js";
import { runDispatch } from "./dispatch.js";
import { readFrontClass } from "./flow-context.js";
import { type FrontResult, runFront } from "./front.js";
import { InfraError, missingGateCause } from "./infra.js";
import { runBoundaryTurn } from "./integration-lock.js";
import {
  hasStopFile,
  launchStopOrBound,
  stopFileCause,
} from "./launch-bounds.js";
import {
  openTasks,
  recordFrontStop,
  statusForIteration,
  unfinishedTasks,
  writeIterationFacts,
} from "./launch-facts.js";
import {
  architectRouteWaiting,
  interruptedRelaunch,
  processedSteers,
  resumeGate,
} from "./launch-resume.js";
import type { GoalRun, IterationRun } from "./launch-run.js";
import {
  collectSteerRoutes,
  type Hold,
  scanInbox,
  sweepHolds,
} from "./mailbox.js";
import { runSteerPm } from "./pm.js";
import { scriptMeta } from "./record.js";
import {
  hasUnreadableArtifact,
  RESUME_REFUSED_STEP,
  RESUME_STEP,
} from "./resume.js";
import { taskStatuses, validateTaskGraph } from "./tasks.js";
import type { State } from "./types.js";

export async function prepareIteration(
  run: GoalRun,
  before: State,
): Promise<IterationRun> {
  const recordsBefore = await run.store.listRecords();
  let resume =
    before.interrupted && run.loopIndex === 0 && !run.resumeForcedOff;
  let resumeHolds: Hold[] = [];
  if (resume) {
    const gate = await resumeGate(run.runtime, before, recordsBefore);
    resumeHolds = gate.holds;
    if (gate.refusal !== undefined) {
      resume = false;
      await run.store.appendRecord(
        scriptMeta(before.iteration, RESUME_REFUSED_STEP),
        { ok: false, cause: makeCause("resume", gate.refusal) },
      );
    }
  }
  const iteration = resume ? before.iteration : before.iteration + 1;
  // An iteration with no architect decision died in its front phase: the
  // ingestion sequence still has to finish and the boundary to run.
  const resumePhase =
    resume && !hasArchitectDecision(recordsBefore, iteration)
      ? "front"
      : "work";
  if (resume) {
    const attempt =
      recordsBefore.filter(
        (r) => r.iteration === iteration && r.step === RESUME_STEP,
      ).length + 1;
    await run.store.appendRecord(scriptMeta(iteration, RESUME_STEP), {
      ok: true,
      outcome: {
        status: "done",
        summary: `resume attempt ${attempt} of iteration ${iteration}`,
        concerns: [],
        forward: [],
      },
    });
  }
  await run.store.sweepTasks(iteration);
  await sweepHolds(run.store, iteration, Object.keys(before.tasks));
  // A front-phase resume re-enters an iteration that never dispatched, so the
  // roster it owes its boundary pack is the previous iteration's. A work-phase
  // resume and a fresh launch read the iteration before this pass, which for a
  // work resume is the resumed iteration itself.
  const drainIteration =
    resumePhase === "front" ? before.iteration - 1 : before.iteration;
  const previousDrainedEpics =
    run.lastDrainedEpics ?? recordedEpicDrains(recordsBefore, drainIteration);
  run.lastDrainedEpics = undefined;
  return {
    run,
    before,
    recordsBefore,
    resume,
    resumePhase,
    resumeHolds,
    iteration,
    previousDrainedEpics,
    digestSteer: null,
    front: { action: "dispatch" },
    decision: "continue",
    seenSteers: [],
    processedBefore: 0,
    humanInterventions: 0,
    frontFinished: false,
  };
}

/**
 * A clean resume is script-only: dispatch reads the records and starts work
 * with no digest and no PM turn first. A problematic resume — an unreadable
 * task file or a graph finding the script cannot derive away — leaves work
 * unreachable unless an agent repairs it, so that state gets the digest and
 * exactly one PM repair turn before dispatch. A relaunch that recovered an
 * interrupted turn continues that turn instead. A resume into an unfinished
 * front phase has no iteration work to repair: the ingestion sequence finishes
 * first and the boundary runs its own digest.
 */
async function runResumeRepair(it: IterationRun): Promise<void> {
  if (interruptedRelaunch(it.run)) return;
  const { runtime, store } = it.run;
  const records = await store.listRecords();
  const tasks = await store.listTasks();
  const state = derive(tasks, records, runtime.configs.process.flows);
  const problematic =
    hasUnreadableArtifact(records, it.iteration) ||
    validateTaskGraph(tasks, { status: taskStatuses(state) }).length > 0;
  if (!problematic) return;
  it.digestSteer = await runBoundaryTurn(
    runtime,
    { iteration: it.iteration, step: "digest" },
    async () => postLaunchDigest(runtime, it.iteration, records),
  );
  if (!it.digestSteer) return;
  const steer = it.digestSteer;
  it.resumeSteerPm = await runBoundaryTurn(
    runtime,
    { iteration: it.iteration, step: "pm" },
    async () =>
      runSteerPm(runtime, {
        iteration: it.iteration,
        state: derive(
          tasks,
          await store.listRecords(),
          runtime.configs.process.flows,
        ),
        tasks,
        steers: [steer],
        cwd: runtime.paths.goalCheckout,
      }),
  );
}

/**
 * A resume of the decision phase has no front turn. The architect is the only
 * consumer of an architect route or an underivable finding, so that is the one
 * case where dispatch must not be forced: the boundary runs first in the same
 * iteration.
 */
async function resumeFront(it: IterationRun): Promise<FrontResult> {
  const boundaryWaiting =
    it.resumeSteerPm?.status === "architect" ||
    (await architectRouteWaiting(it.run.store));
  return { action: boundaryWaiting ? "boundary" : "dispatch" };
}

/** A front turn's stop is final for the launch: record its decision and report it. */
async function runFrontPhase(it: IterationRun): Promise<FrontResult> {
  const { runtime, store } = it.run;
  const front = await runFront(runtime, {
    iteration: it.iteration,
    state: it.before,
  });
  if (front.action === "blocked") {
    const cause = `${front.step ?? "front"} turn ended the launch as blocked: ${
      front.cause ?? "unknown cause"
    }`;
    await recordFrontStop(store, it.iteration, "blocked", cause);
    it.lastSummary = await writeIterationFacts(
      runtime,
      it.iteration,
      "blocked-by-user",
      0,
      makeCause("boundary", cause),
    );
    it.stopCause = makeCause("boundary", cause);
  }
  if (front.action === "infra") {
    const cause = `${front.step ?? "front"} turn ended the launch as infra: ${
      front.cause ?? "unknown cause"
    }; relaunch to retry`;
    it.lastSummary = await writeIterationFacts(
      runtime,
      it.iteration,
      "stopped-with-debt",
      0,
      makeCause("boundary", cause),
    );
    it.ended = "infra";
    it.stopCause = makeCause("boundary", cause);
  }
  if (front.action === "stop-file") {
    it.ended = "stop-file";
    it.stopCause = stopFileCause(runtime);
  }
  return front;
}

async function stopForBoundOrFile(
  it: IterationRun,
  records?: readonly import("./types.js").StepRecord[],
): Promise<boolean> {
  const stopped = await launchStopOrBound({
    runtime: it.run.runtime,
    records: records ?? (await it.run.store.listRecords()),
    launchStartedAt: it.run.launchStartedAt,
    launchSeqAfter: it.run.launchSeqAfter,
  });
  if (!stopped) return false;
  it.ended = stopped.ended;
  it.stopCause = stopped.cause;
  return true;
}

/** One architect consult in this iteration, its decision and stop applied. */
async function admitBoundary(
  it: IterationRun,
  opts: { frontPack?: string; upscope?: boolean } = {},
): Promise<void> {
  const { runtime } = it.run;
  if (await stopForBoundOrFile(it)) return;
  it.boundary = await runBoundary(runtime, {
    ...(it.previousDrainedEpics.length > 0
      ? { drainedEpics: it.previousDrainedEpics }
      : {}),
    relaunch:
      it.run.relaunch && it.run.loopIndex === 0 && !it.run.resumeForcedOff,
    // A repair resume already wrote this iteration's digest and posted it as
    // a steer; a clean resume and an interrupt relaunch run none. Either way a
    // second scout turn would duplicate or invent evidence.
    ...(it.resume || interruptedRelaunch(it.run) ? { digest: false } : {}),
    iteration: it.iteration,
    ...(opts.frontPack ? { frontPack: opts.frontPack } : {}),
    ...(opts.upscope ? { upscope: true } : {}),
    runConfigPath: runtime.configs.files?.run,
  });
  it.iteration = it.boundary.iteration;
  it.decision = it.boundary.decision;
  it.seenSteers = it.boundary.seenSteers;
  if (it.boundary.stop) {
    it.ended = "infra";
    it.stopCause = makeCause(
      "boundary",
      `infrastructure stop during iteration ${it.iteration}: ${infraCause(it.boundary.stop)}; relaunch to retry`,
    );
  } else if (it.boundary.stoppedByFile || hasStopFile(runtime)) {
    it.ended = "stop-file";
    it.stopCause = stopFileCause(runtime);
  }
}

/** The architect turn, when the front sent the iteration to the boundary. */
async function runBoundaryStage(it: IterationRun): Promise<void> {
  if (it.front.action !== "boundary") return;
  await admitBoundary(it, { frontPack: it.front.packPath });
}

/** Dispatch, when the boundary did not decide and nothing stopped the launch. */
async function runDispatchStage(it: IterationRun): Promise<void> {
  if (
    it.decision !== "continue" ||
    it.ended !== undefined ||
    it.run.signals.shouldStop()
  )
    return;
  // A plan or pending steer sends the front straight to the boundary, and a
  // decision-phase resume skips it too; none of those paths runs ingestion.
  // Check the gate here, where every path commits to starting work.
  let missingGate: string | undefined;
  try {
    missingGate = missingGateCause(it.run.runtime);
  } catch (err) {
    if (!(err instanceof InfraError)) throw err;
    missingGate = err.message;
  }
  if (missingGate !== undefined) {
    it.ended = "infra";
    it.dispatchCause = makeCause(
      "boundary",
      `launch ended before dispatch as infra: ${missingGate}; relaunch to retry`,
    );
    it.stopCause = it.dispatchCause;
    return;
  }
  if (await stopForBoundOrFile(it)) return;
  // Consults are bounded per iteration and per epic: this map counts what
  // each epic spent during this dispatch, and the run tally keeps the total.
  const spentByEpic = new Map<string, number>();
  it.dispatched = await runDispatch(it.run.runtime, {
    iteration: it.iteration,
    seenSteers: it.seenSteers,
    signals: it.run.signals,
    launchStartedAt: it.run.launchStartedAt,
    launchSeqAfter: it.run.launchSeqAfter,
    consultBound: {
      hasUnit: (epic: string) =>
        (spentByEpic.get(epic) ?? 0) <
        (it.run.runtime.limits.epicConsults ?? 1),
      spend: (epic: string) => {
        spentByEpic.set(epic, (spentByEpic.get(epic) ?? 0) + 1);
        it.run.epicConsults += 1;
      },
    },
    sleep: it.run.sleep,
  });
  const drained = it.dispatched.drainedEpics ?? [];
  it.run.lastDrainedEpics = drained;
  await recordEpicDrains(it.run.store, it.iteration, drained);
  it.dispatchCause = it.dispatched.cause;
  if (it.dispatched.reason === "promote") {
    // The promote tasks were recorded finished and the operator promotes the
    // goal build before the relaunch; nothing else in this launch runs.
    it.ended = "promote";
    it.stopCause = it.dispatched.cause;
    return;
  }
  if (it.dispatched.reason === "stop-file") {
    it.ended = "stop-file";
    it.stopCause = it.dispatched.cause ?? stopFileCause(it.run.runtime);
    return;
  }
  if (it.dispatched.reason !== "infra" && it.dispatched.reason !== "cancelled")
    return;
  it.ended = it.dispatched.reason;
  if (it.dispatched.reason !== "infra") return;
  it.dispatchCause = makeCause(
    "boundary",
    `infrastructure stop during iteration ${it.iteration}: ${
      it.dispatched.cause ? formatCause(it.dispatched.cause) : "unknown cause"
    }; relaunch to retry`,
  );
  it.stopCause = it.dispatchCause;
}

/**
 * Only steers the dying pass already claimed stay seen: architect-seen (a
 * presented/unanswered record) or PM-claimed (a hold file or a committed
 * route record). Anything else in the inbox never reached a consumer, so
 * dispatch must give it its PM steer turn instead of dropping it as already
 * read.
 */
async function resumeSeenSteers(it: IterationRun): Promise<string[]> {
  const inbox = await scanInbox(it.run.store);
  const holdSteers = new Set(it.resumeHolds.map((h) => h.steer));
  const routed = new Set(collectSteerRoutes(it.recordsBefore).keys());
  const presented = new Set<string>();
  for (const rec of it.recordsBefore) {
    if (
      (rec.step === "steer-presented" || rec.step === "steer-unanswered") &&
      rec.slug
    )
      presented.add(rec.slug);
  }
  const seen = inbox
    .filter(
      (s) => holdSteers.has(s.id) || presented.has(s.id) || routed.has(s.id),
    )
    .map((s) => s.id);
  // The digest steer was just claimed by the resume PM turn; dispatch must not
  // hand it a second PM turn.
  if (it.digestSteer) seen.push(it.digestSteer.id);
  return seen;
}

/**
 * A front path that landed records its own stop. An upscope park rewrote the
 * class mid-dispatch: no front stop is recorded and the caller admits the
 * architect in this same iteration, so the escalation is not deferred.
 */
async function finishFront(
  it: IterationRun,
): Promise<"finished" | "escalated" | undefined> {
  // A decision-phase resume has no front path to stop: its dispatch is the
  // boundary's. A front-phase resume still owes the front's stop, and it is
  // this iteration's decision or the goal would report a phantom next one.
  if (
    (it.resume && it.resumePhase === "work") ||
    it.front.action !== "dispatch" ||
    it.dispatched?.reason !== "boundary"
  )
    return undefined;
  const { runtime, store } = it.run;
  let escalated = false;
  try {
    escalated = readFrontClass(runtime)?.class === "bigger";
  } catch {
    escalated = false;
  }
  if (escalated) return "escalated";
  const afterDispatch = derive(
    await store.listTasks(),
    await store.listRecords(),
    runtime.configs.process.flows,
  );
  const unfinished = unfinishedTasks(afterDispatch);
  const landed =
    Object.keys(afterDispatch.tasks).length > 0 && unfinished.length === 0;
  await recordFrontStop(
    store,
    it.iteration,
    landed ? "done" : "blocked",
    landed
      ? `front path landed every task in iteration ${it.iteration}`
      : `front path stopped with ${unfinished.join(", ")} in iteration ${it.iteration}`,
  );
  return "finished";
}

/**
 * The same-launch escalation: the standalone task answered upscope yes, so the
 * architect consults now, on the branch and concerns the park kept, instead of
 * ending the launch and rebuilding the task context next launch. The class is
 * already bigger and no plan exists yet; the boundary handles that empty state
 * as a bigger launch does.
 */
async function runEscalatedBoundary(it: IterationRun): Promise<void> {
  await admitBoundary(it, { upscope: true });
}

/** True when a resumed dispatch left non-terminal work behind: the boundary must run next. */
function settledResume(it: IterationRun, after: State): boolean {
  if (!it.resume || it.boundary !== undefined || it.dispatched === undefined)
    return false;
  const everyLanded = Object.values(after.tasks).every(
    (task) =>
      task.status === "merged" ||
      task.status === "finished" ||
      task.status === "cancelled",
  );
  return (
    it.dispatched.taskTurnsStarted === 0 ||
    it.dispatched.planCheck === "architect" ||
    (it.dispatched.reason === "boundary" && everyLanded)
  );
}

/**
 * Writes the iteration's facts and decides whether the launch continues. A
 * resume that ran no boundary and started no task turn is not a pass: give the
 * budget back and make the next loop run the boundary.
 */
async function settleIteration(
  it: IterationRun,
): Promise<"continue" | "stop" | "giveBack"> {
  const { runtime, store, signals } = it.run;
  const records = await store.listRecords();
  if (
    !it.ended &&
    it.decision === "continue" &&
    !it.frontFinished &&
    (await stopForBoundOrFile(it, records)) &&
    it.ended === "launch-bound"
  ) {
    it.dispatchCause = it.dispatchCause ?? it.stopCause;
  }
  const afterStop = derive(
    await store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  const stopped = it.ended !== undefined;
  const status = statusForIteration({
    decision: it.decision,
    ended: it.ended,
    stopped,
    signalsStopped: signals.shouldStop(),
    goal: afterStop.goal,
  });
  // A resumed iteration that ends at the boundary has no architect turn to
  // hand the stuck state to in this iteration; the cause travels in the
  // summary the next iteration's architect reads in its pack.
  const open = it.resume ? openTasks(afterStop) : [];
  const stuckCause =
    it.dispatched?.reason === "boundary" && open.length > 0
      ? makeCause(
          "stuck",
          `resumed iteration ${it.iteration}: nothing dispatchable, non-terminal work remains: ${open.join(", ")}`,
        )
      : undefined;
  it.lastSummary = await writeIterationFacts(
    runtime,
    it.iteration,
    status,
    it.humanInterventions,
    it.boundary?.cause
      ? makeCause("boundary", it.boundary.cause)
      : (it.dispatchCause ?? stuckCause),
  );
  it.run.lastSummary = it.lastSummary;
  it.run.ended = it.ended;
  it.run.stopCause = it.stopCause;
  if (it.decision !== "continue" || stopped || signals.shouldStop())
    return "stop";
  if (it.frontFinished) return "stop";
  if (!settledResume(it, afterStop)) return "continue";
  // An empty, architect-summoning, or fully landed resume that ran no boundary
  // is not a pass: give the budget back and go straight to the boundary. A
  // resume that did rule already made this iteration's progress, so it keeps
  // the pass and never loops back into a consult.
  it.run.resumeForcedOff = true;
  return "giveBack";
}

/** One iteration: resume repair, front, boundary, dispatch, facts. */
export async function runIteration(
  it: IterationRun,
): Promise<"continue" | "stop" | "giveBack"> {
  // The decision phase resumes straight into dispatch; the front phase still
  // owes its ingestion sequence and its boundary, so it re-enters the front.
  const decisionPhase = it.resume && it.resumePhase === "work";
  if (decisionPhase) await runResumeRepair(it);
  it.processedBefore = await processedSteers(it.run.store);
  it.front = decisionPhase ? await resumeFront(it) : await runFrontPhase(it);
  if (
    it.front.action === "blocked" ||
    it.front.action === "infra" ||
    it.front.action === "stop-file"
  )
    return stopIteration(it);
  if (it.resume) it.seenSteers = await resumeSeenSteers(it);
  await runBoundaryStage(it);
  it.run.iterations += 1;
  await runDispatchStage(it);
  const frontEnd = await finishFront(it);
  if (frontEnd === "escalated") await runEscalatedBoundary(it);
  // Count after every turn this iteration ran, including the same-launch consult.
  it.humanInterventions = Math.max(
    0,
    (await processedSteers(it.run.store)) - it.processedBefore,
  );
  it.frontFinished = frontEnd !== undefined;
  return settleIteration(it);
}

function stopIteration(it: IterationRun): "stop" {
  it.run.lastSummary = it.lastSummary;
  it.run.ended = it.ended;
  it.run.stopCause = it.stopCause;
  return "stop";
}
