/**
 * The repair of a problematic resume: budgeted PM turns over the artifacts the
 * script cannot read, and the launch stop when the budget leaves one broken.
 */
import { errorMessage } from "../core/text.js";
import { makeCause } from "./cause.js";
import { DEFAULT_RESUME_REPAIR_TURNS } from "./config/run-schema.js";
import { deriveForRuntime } from "./derive.js";
import { postDigestSteer, writeLaunchDigest } from "./digest.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { hasStopFile } from "./launch-bounds.js";
import { writeIterationFacts } from "./launch-facts.js";
import { interruptedRelaunch } from "./launch-resume.js";
import type { IterationRun } from "./launch-run.js";
import {
  isArchitectRoute,
  markProcessed,
  readHolds,
  type Steer,
  steerProvenance,
} from "./mailbox.js";
import { runSteerPm, type SteerPmRun } from "./pm.js";
import { hasUnreadableArtifact, UNREADABLE_STEPS } from "./resume.js";
import type {
  KernelRuntime,
  SteerRoute,
  StepRecord,
  TaskFile,
  TaskStatus,
} from "./types.js";

/**
 * A clean resume is script-only: dispatch reads the records and starts work
 * with no digest and no PM turn first. A problematic resume — an unreadable
 * quarantined task or hold artifact — leaves work unreachable unless an agent
 * repairs it, so that state gets the digest and a PM repair turn before
 * dispatch. An artifact the turn leaves broken earns further turns, each told
 * what is still broken, up to `limits.resumeRepairTurns`; a broken artifact at
 * that budget stops the launch. A PM that hands the repair to the architect
 * ends the turns: the boundary is its consumer. Readable graph findings (e.g.
 * a stale base edge) never preempt dispatch globally: independent ready work
 * dispatches first, and `next` refuses only the continuation whose base edge is
 * stale until the boundary PM repairs it.
 * A relaunch that recovered an interrupted turn continues that turn instead.
 * A resume into an unfinished front phase has no iteration work to repair:
 * the ingestion sequence finishes first and the boundary runs its own digest.
 */
export async function runResumeRepair(it: IterationRun): Promise<void> {
  if (interruptedRelaunch(it.run)) return;
  const { runtime, store, signals } = it.run;
  const records = await store.listRecords();
  if (!hasUnreadableArtifact(records, it.iteration)) return;
  let broken = await brokenArtifacts(runtime, it.iteration, records);
  // A repair an earlier launch of this iteration landed spends no further turn.
  if (broken.length === 0 && repairRouted(records, it.iteration)) return;
  const digestRel = await runBoundaryTurn(
    runtime,
    { iteration: it.iteration, step: "digest" },
    async () => writeLaunchDigest(runtime, it.iteration, records),
  );
  if (!digestRel) return;
  // Without a plan the steer PM runs no turn: the architect takes the steer.
  const planned = await store.plans.exists();
  const turns = runtime.limits.resumeRepairTurns ?? DEFAULT_RESUME_REPAIR_TURNS;
  for (let turn = 1; turn <= turns; turn++) {
    const steer = await postDigestSteer(runtime, it.iteration, digestRel, {
      broken,
      turn,
      turns,
    });
    if (!steer) return;
    it.digestSteer = steer;
    const run = await runRepairTurn(it, steer);
    it.resumeSteerPm = run;
    const route = routeFor(run, steer);
    if (!planned || handsOn(route)) return;
    if (signals.shouldStop() || hasStopFile(runtime)) return;
    broken = await brokenArtifacts(
      runtime,
      it.iteration,
      await store.listRecords(),
    );
    if (broken.length === 0) return;
    // An unrouted steer is superseded by the next turn's, or by the stop.
    if (route === undefined) await markProcessed(store, steer);
  }
  await stopOnBrokenArtifacts(it, broken, turns);
}

async function runRepairTurn(
  it: IterationRun,
  steer: Steer,
): Promise<SteerPmRun> {
  const { runtime, store } = it.run;
  const tasks = await store.listTasks();
  return runBoundaryTurn(
    runtime,
    { iteration: it.iteration, step: "pm" },
    async () =>
      runSteerPm(runtime, {
        iteration: it.iteration,
        state: deriveForRuntime(runtime, tasks, await store.listRecords()),
        tasks,
        steers: [steer],
        cwd: runtime.paths.goalCheckout,
      }),
  );
}

/** The PM's route for this repair steer, or `infra` for an outage stop. */
function routeFor(
  run: SteerPmRun,
  steer: Steer,
): SteerRoute | "infra" | undefined {
  if (run.status === "infra") return "infra";
  return run.routes.find((entry) => entry.steer === steer.id)?.route;
}

/** Whether no further repair turn may follow: an outage, or the architect's boundary takes the repair. */
function handsOn(route: SteerRoute | "infra" | undefined): boolean {
  if (route === undefined) return false;
  if (route === "infra" || route === "intent" || route === "stall") return true;
  return isArchitectRoute(route);
}

async function stopOnBrokenArtifacts(
  it: IterationRun,
  broken: readonly string[],
  turns: number,
): Promise<void> {
  const cause = makeCause(
    "quarantine",
    `resume repair budget of ${turns} PM turn(s) spent, still broken: ${broken.join("; ")}`,
  );
  it.lastSummary = await writeIterationFacts(
    it.run.runtime,
    it.iteration,
    "stopped-with-debt",
    0,
    cause,
  );
  it.ended = "launch-bound";
  it.stopCause = cause;
}

/**
 * The resumed iteration's quarantined artifacts still broken, one line each
 * with the artifact and the cause. A quarantined task is repaired once its
 * file reads again, or once no open task names it and a digest `task` route
 * filed a replacement task for that slug (its own slug extended by `-` or
 * `.`, with that steer's provenance). A quarantined hold leaves nothing
 * broken while the holds read cleanly.
 */
async function brokenArtifacts(
  runtime: KernelRuntime,
  iteration: number,
  records: readonly StepRecord[],
): Promise<string[]> {
  const quarantines = records.filter(
    (record) =>
      record.iteration === iteration && UNREADABLE_STEPS.has(record.step),
  );
  const quarantinedSlugs = [
    ...new Set(
      quarantines
        .map((record) => record.slug)
        .filter((slug): slug is string => slug !== undefined),
    ),
  ];
  const tasks = await runtime.store.listTasks();
  const states = deriveForRuntime(runtime, tasks, [...records]).tasks;
  const open = tasks.filter((task) => !isSettled(states[task.slug]?.status));
  const readable = new Set(tasks.map((task) => task.slug));
  const broken = new Map<string, string>();
  let holdQuarantined = false;
  for (const record of quarantines) {
    if (record.slug === undefined) {
      holdQuarantined = true;
      continue;
    }
    const slug = record.slug;
    if (readable.has(slug) || isSettled(states[slug]?.status)) continue;
    const dependents = open
      .filter((task) => task.deps.includes(slug) || task.base === slug)
      .map((task) => task.slug);
    if (
      dependents.length === 0 &&
      replacedByDigestTask(
        tasks,
        slug,
        quarantinedSlugs,
        records,
        iteration,
        record.seq,
      )
    )
      continue;
    const needed =
      dependents.length > 0
        ? ` (still needed by ${dependents.join(", ")})`
        : "";
    broken.set(slug, `${record.cause?.detail}${needed}`);
  }
  return [
    ...broken.values(),
    ...(holdQuarantined ? await brokenHolds(runtime) : []),
  ];
}

/**
 * Whether a readable task filed through a digest `task` route committed after
 * `after` replaces `slug`. When multiple quarantined slugs prefix the new
 * task's slug, only the longest prefix matches so one replacement cannot clear
 * a shorter unrelated quarantine.
 */
function replacedByDigestTask(
  tasks: readonly TaskFile[],
  slug: string,
  quarantinedSlugs: readonly string[],
  records: readonly StepRecord[],
  iteration: number,
  after: number,
): boolean {
  const steerIds = routedTaskSteers(records, iteration, after);
  if (steerIds.size === 0) return false;
  return tasks.some((task) => {
    const provenance = steerProvenance(task.source);
    if (!provenance || !steerIds.has(provenance)) return false;
    return longestQuarantinedPrefix(task.slug, quarantinedSlugs) === slug;
  });
}

function longestQuarantinedPrefix(
  candidate: string,
  quarantinedSlugs: readonly string[],
): string | undefined {
  let best: string | undefined;
  for (const slug of quarantinedSlugs) {
    if (candidate.startsWith(`${slug}-`) || candidate.startsWith(`${slug}.`)) {
      if (best === undefined || slug.length > best.length) best = slug;
    }
  }
  return best;
}

/** Digest `task` steer ids committed for `iteration` strictly after `after`. */
function routedTaskSteers(
  records: readonly StepRecord[],
  iteration: number,
  after: number,
): Set<string> {
  const ids = new Set<string>();
  for (const record of records) {
    if (
      record.seq <= after ||
      record.step !== "steer-routes" ||
      record.actor !== "script"
    )
      continue;
    for (const entry of record.outcome?.steerRoutes ?? []) {
      if (
        entry.steer.startsWith(`digest-${iteration}-`) &&
        entry.route === "task"
      ) {
        ids.add(entry.steer);
      }
    }
  }
  return ids;
}

async function brokenHolds(runtime: KernelRuntime): Promise<string[]> {
  try {
    const { findings } = await readHolds(runtime.store);
    return findings.map(
      (finding) => `hold file ${finding.file}: ${finding.reason}`,
    );
  } catch (err) {
    return [`holds could not be read: ${errorMessage(err)}`];
  }
}

/** Whether a PM routed a repair digest of this iteration after its latest quarantine. */
function repairRouted(
  records: readonly StepRecord[],
  iteration: number,
): boolean {
  const after = Math.max(
    ...records
      .filter(
        (record) =>
          record.iteration === iteration && UNREADABLE_STEPS.has(record.step),
      )
      .map((record) => record.seq),
  );
  return records.some(
    (record) =>
      record.seq > after &&
      record.step === "steer-routes" &&
      record.actor === "script" &&
      record.outcome?.steerRoutes?.some((entry) =>
        entry.steer.startsWith(`digest-${iteration}-`),
      ),
  );
}

function isSettled(status: TaskStatus | undefined): boolean {
  return status === "merged" || status === "finished" || status === "cancelled";
}
