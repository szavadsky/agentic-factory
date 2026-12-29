/**
 * The boundary stage of one iteration: the launch-bound/stop-file check that
 * guards every stage, and the architect consult it admits — its decision and
 * stop applied to the iteration.
 */
import { runBoundary } from "./boundary.js";
import { infraCause, makeCause } from "./cause.js";
import {
  hasStopFile,
  launchStopOrBound,
  stopFileCause,
} from "./launch-bounds.js";
import { interruptedRelaunch } from "./launch-resume.js";
import type { IterationRun } from "./launch-run.js";
import { ownerOnlyFault } from "./owner-only-faults.js";

export async function stopForBoundOrFile(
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
export async function admitBoundary(
  it: IterationRun,
  opts: { frontPack?: string } = {},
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
    runConfigPath: runtime.configs.files?.run,
  });
  it.iteration = it.boundary.iteration;
  it.decision = it.boundary.decision;
  it.seenSteers = it.boundary.seenSteers;
  if (it.boundary.stop) {
    const ownerOnly = ownerOnlyFault(runtime);
    it.ended = "infra";
    it.stopCause = makeCause(
      "boundary",
      ownerOnly?.message ??
        `infrastructure stop during iteration ${it.iteration}: ${infraCause(it.boundary.stop)}; relaunch to retry`,
    );
  } else if (it.boundary.stoppedByFile || hasStopFile(runtime)) {
    it.ended = "stop-file";
    it.stopCause = stopFileCause(runtime);
  }
}

/** The architect turn, when the front sent the iteration to the boundary. */
export async function runBoundaryStage(it: IterationRun): Promise<void> {
  if (it.front.action !== "boundary") return;
  await admitBoundary(it, { frontPack: it.front.packPath });
}
