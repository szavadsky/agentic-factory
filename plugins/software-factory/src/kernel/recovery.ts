import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  worktreeConflictDetail,
  worktreeConflicts,
} from "../core/git/merge.js";
import { logger } from "../core/logger.js";
import { hostOs } from "../core/os/index.js";
import { writeYamlAtomic } from "../core/records/io.js";
import { currentLaunchId } from "../core/seam-marker.js";
import { launchIdentityFor, launchStepDir } from "./agent/launch-folder.js";
import {
  deliveredOutcomeFile,
  presentedOutcomePath,
} from "./agent/launch-folder-records.js";
import { BASELINE_INFRA_STEP } from "./baseline-state.js";
import { formatCause } from "./cause.js";
import { commitStep } from "./flow-commit.js";
import { deliveredIngestionComplete, ingestionStepIds } from "./ingestion.js";
import { legacyFyiConcernIndexes } from "./legacy-outcome.js";
import { OutcomeInvalidError, readDeliveredOutcome } from "./outcome.js";
import { dropUnofferedDismissals } from "./outcome-expectation.js";
import { restorePendingTurnSnapshots } from "./pm/turn-snapshot.js";
import type { OwnerLivenessOs } from "./recovery-types.js";
import { backfillSummaries } from "./summary.js";
import {
  type ArtifactStore,
  type KernelRuntime,
  type Outcome,
  outcomeSchema,
  type RecordOrphanEvidence,
  type StepRecord,
} from "./types.js";
import { OUTCOME_CONTRACT_VERSION } from "./types/outcome.js";
import { ensureTaskWorktree, prepareIntegrationCheckout } from "./worktree.js";

interface SettledRecords {
  closed: number;
  /** Of the closed ones, the records sealed with a delivered outcome. */
  adopted: number;
  /** The parsed records that were closed (unparseable dirs have none). */
  closedRecords: StepRecord[];
}

/**
 * True only when the stamped owner pid is alive, this boot, and the same
 * process instance (start-time token matches when recorded; with no token,
 * a matching recorded bootId is the proof; no token and no bootId is
 * unproven and returns false). The current process's own pid always
 * returns false because leftovers of an earlier launch in this process
 * are not a concurrent launch.
 */
export function recordOwnerIsLive(
  owner:
    | { pid: number; bootId?: string; processStartTime?: string }
    | undefined,
  os: OwnerLivenessOs,
  selfPid: number = process.pid,
): boolean {
  if (owner === undefined) return false;
  if (owner.pid === selfPid) return false;
  if (!os.isProcessAlive(owner.pid)) return false;
  if (owner.bootId !== undefined) {
    const currentBootId = os.bootId();
    if (currentBootId !== undefined && owner.bootId !== currentBootId)
      return false;
  }
  if (owner.processStartTime !== undefined) {
    return os.processStartTime(owner.pid) === owner.processStartTime;
  }
  if (owner.bootId !== undefined) return owner.bootId === os.bootId();
  return false;
}

interface CloseUnendedOptions {
  closedBy: "recovery" | "dispatch";
  /** Seal already-ended records read-only too (launch recovery only). */
  sealEnded: boolean;
  /** Recovery adopts valid completed ingestion outcomes instead of crashing them. */
  adoptOutcome?: (record: StepRecord) => AdoptedOutcome | undefined;
  /** Slugs whose in-flight turns this launch owns; their records stay open. */
  skipSlugs?: ReadonlySet<string>;
  /** Dispatch only: records stamped by this launch stay open. */
  skipSelfOwned?: boolean;
  /** Startup: this launch's records of these steps stay open; they are its own live background work. */
  skipSelfOwnedSteps?: ReadonlySet<string>;
  /**
   * The OS surface proving a stamped owner still lives; records whose
   * owner is provably live are neither sealed nor tree-committed.
   */
  ownerOs?: OwnerLivenessOs;
}

/** A delivered outcome and the file it was read from, beside the record's own. */
interface AdoptedOutcome {
  outcome: Outcome;
  file: string;
  recordFile: string;
  advisories: string[];
  stampVersion: boolean;
}

type StoredConcern = Outcome["concerns"][number] & { open?: boolean };

/** Carries the legacy `fyi` not-open fact onto the versioned adopted outcome. */
function withLegacyFyiNotOpen(
  outcome: Outcome,
  legacyFyi: ReadonlySet<number>,
): Outcome {
  if (legacyFyi.size === 0) return outcome;
  const concerns: StoredConcern[] = outcome.concerns.map((concern, index) =>
    legacyFyi.has(index) ? { ...concern, open: false } : concern,
  );
  return { ...outcome, concerns };
}

/**
 * The outcome a killed ingestion turn already delivered and its step backs with
 * the promised artifact, or undefined when there is none to adopt. An agent
 * writes its outcome before the kernel records the turn's end, so a hard death
 * mid-step leaves a valid `outcome.yaml` behind an unended record. These steps
 * have no mechanical settle after the turn: the files the agent wrote are the
 * product and the outcome only reports them, so a delivered outcome that
 * completes the step is its result. Recovery applies the step's completion
 * predicate, not just the file's schema: a scout that said done but never wrote
 * its code map, or a front without its class, stays unfinished and reruns.
 * Usage does not survive the process that measured it: the adopted turn carries
 * none and prices as an unpriced turn, never as a guess. A task turn is never
 * adopted — its commit and checks settle after the turn — and a malformed file
 * was never a result.
 */
function deliveredIngestionOutcome(
  runtime: KernelRuntime,
  steps: ReadonlySet<string>,
  record: StepRecord,
): AdoptedOutcome | undefined {
  if (record.actor !== "agent") return undefined;
  if (!steps.has(record.step)) return undefined;
  const recordFile = runtime.store.records.file(record, "outcome.yaml");
  const stepDir = launchStepDir(
    runtime.paths.goalCheckout,
    launchIdentityFor(runtime, record),
    record.step,
  );
  const file = deliveredOutcomeFile(
    presentedOutcomePath(runtime, recordFile, stepDir),
    recordFile,
  );
  try {
    const delivered = readDeliveredOutcome(file, "", outcomeSchema);
    if (delivered === null) return undefined;
    const outcome = delivered.outcome;
    // Ingestion turns run under the "any" expectation.
    const advisories = [
      ...(delivered.advisories ?? []),
      ...dropUnofferedDismissals(outcome, "any"),
    ];
    const stampVersion = outcome.version === undefined;
    const base: Outcome = stampVersion
      ? { ...outcome, version: OUTCOME_CONTRACT_VERSION }
      : outcome;
    const legacyFyi = stampVersion
      ? legacyFyiConcernIndexes(parseYaml(delivered.text))
      : new Set<number>();
    const adopted = withLegacyFyiNotOpen(base, legacyFyi);
    return deliveredIngestionComplete(runtime, record.step, adopted)
      ? { outcome: adopted, file, recordFile, advisories, stampVersion }
      : undefined;
  } catch (err) {
    if (err instanceof OutcomeInvalidError) return undefined;
    throw err;
  }
}

/**
 * Steps this launch runs in the background while startup recovery scans: the
 * preflight base check writes its `baseline` record concurrently, and it is
 * live, not an orphan of a dead launch.
 */
export const PREFLIGHT_STEPS: ReadonlySet<string> = new Set([
  "baseline",
  BASELINE_INFRA_STEP,
]);

/** Writes the adopted outcome into the record when a mark was dropped or the version stamped. */
async function writeAdoptedOutcome(adopted: AdoptedOutcome): Promise<void> {
  // Parity with a finished turn: the record holds its outcome file, which
  // record reads take over `end.yaml`, so a dropped mark or a stamped
  // contract version is rewritten there.
  if (adopted.advisories.length > 0 || adopted.stampVersion)
    await writeYamlAtomic(adopted.recordFile, adopted.outcome);
  else if (adopted.file !== adopted.recordFile)
    await fs.promises.copyFile(adopted.file, adopted.recordFile);
}

async function settleRecordDir(
  store: ArtifactStore,
  dir: Awaited<ReturnType<ArtifactStore["records"]["dirs"]>>[number],
  record: StepRecord | undefined,
  adopted: AdoptedOutcome | undefined,
  options: CloseUnendedOptions,
  checkedAt: string,
): Promise<"closed" | "adopted" | "skipped"> {
  if (!dir.started) return "skipped";
  if (dir.ended) {
    if (options.sealEnded) await store.records.seal(dir.name);
    return "skipped";
  }
  if (
    record?.slug !== undefined &&
    options.skipSlugs?.has(record.slug) === true
  ) {
    return "skipped";
  }
  if (options.skipSelfOwned && record?.owner?.launchId === currentLaunchId()) {
    return "skipped";
  }
  if (
    record !== undefined &&
    options.skipSelfOwnedSteps?.has(record.step) === true &&
    record.owner?.launchId === currentLaunchId()
  ) {
    return "skipped";
  }
  if (
    record !== undefined &&
    options.ownerOs !== undefined &&
    recordOwnerIsLive(record.owner, options.ownerOs)
  )
    return "skipped";
  const orphan: RecordOrphanEvidence = {
    reason: record
      ? "record left unended by a dead launch"
      : "unparseable started.yaml",
    closedBy: options.closedBy,
    checkedAt,
  };
  if (adopted !== undefined) {
    await writeAdoptedOutcome(adopted);
    await store.records.close(dir.name, {
      stop: { kind: "done" },
      ok: true,
      outcome: adopted.outcome,
      ...(adopted.advisories.length > 0
        ? { advisories: adopted.advisories }
        : {}),
      orphan,
    });
    return "adopted";
  }
  await store.records.close(dir.name, {
    stop: { kind: "infra", cause: "crash" },
    ok: false,
    orphan,
  });
  return "closed";
}

/**
 * Closes every unended record the caller does not own. Under the goal lock an
 * unended record at launch recovery is simply dead — its launch is gone — and
 * during dispatch an unended record whose slug is not running in this launch
 * is an orphan the dying launch left. An ingestion step's delivered outcome
 * is adopted when it completes the step: the record is sealed `done` with
 * that outcome, so the step stays completed and the relaunch resumes its
 * iteration instead of rerunning it. Every other record is closed as a bare
 * `infra: crash` with no cause, details, usage, prompt bytes or outcome;
 * derive does not count it as a reported crash: the seal carries
 * `orphan.closedBy: "recovery"`, so it earns no crash-repeat strike and
 * counts as no turn, and the interrupted step simply re-queues; only
 * crashes a live launch reports raise the infra signal. Never invent an
 * outcome, usage or commit here: commitInterruptedTrees commits the interrupted
 * turn's tree right after sealing. A record whose stamped owner is provably
 * a still-live other kernel is left open (skipped), so it is neither sealed
 * as an orphan nor in `closedRecords` for `commitInterruptedTrees`; a live
 * owner is not an orphan to recommit under. Still free in derive:
 * quota/rate/network/auth/overflow/glitch stops and drain (tasks never
 * started). An interrupted agent turn's worktree is kept: the sweep removes
 * terminal tasks only, so the relaunch continues that turn in the tree it was
 * already working in.
 */
async function closeUnendedRecords(
  store: ArtifactStore,
  options: CloseUnendedOptions,
): Promise<SettledRecords> {
  const openByDir = new Map<string, StepRecord>();
  const adopted = new Map<string, AdoptedOutcome>();
  for (const record of await store.listRecords()) {
    if (record.endedAt !== undefined) continue;
    const dir = path.resolve(store.records.dir(record));
    openByDir.set(dir, record);
    if (options.adoptOutcome !== undefined) {
      const delivered = options.adoptOutcome(record);
      if (delivered !== undefined) adopted.set(dir, delivered);
    }
  }
  const checkedAt = new Date().toISOString();
  const closedRecords: StepRecord[] = [];
  let closed = 0;
  let adoptedCount = 0;
  for (const dir of await store.records.dirs()) {
    const resolved = path.resolve(dir.path);
    const record = openByDir.get(resolved);
    const result = await settleRecordDir(
      store,
      dir,
      record,
      adopted.get(resolved),
      options,
      checkedAt,
    );
    if (result === "skipped") continue;
    if (result === "adopted") adoptedCount += 1;
    if (record !== undefined) closedRecords.push(record);
    closed += 1;
  }
  return { closed, adopted: adoptedCount, closedRecords };
}

async function recoveredWorktreeConflict(
  ensured: Awaited<ReturnType<typeof ensureTaskWorktree>>,
): Promise<string[]> {
  const conflictDetails: string[] = [];
  for (const entry of ensured.repos) {
    const conflictDetail = worktreeConflictDetail(
      await worktreeConflicts(entry.path),
    );
    if (conflictDetail) {
      conflictDetails.push(
        ensured.repos.length > 1
          ? `${path.basename(entry.repoRoot)}: ${conflictDetail}`
          : conflictDetail,
      );
    }
  }
  return conflictDetails.sort();
}

/**
 * Commits the tree of every interrupted agent turn the dead launch left
 * behind, so dispatch relaunches from committed work instead of a dirty
 * worktree whose changes the next turn would discard.
 */
async function commitInterruptedTrees(
  runtime: KernelRuntime,
  records: StepRecord[],
): Promise<void> {
  const bySlug = new Map<string, StepRecord>();
  for (const record of records) {
    if (record.actor !== "agent" || record.slug === undefined) continue;
    if (!bySlug.has(record.slug)) bySlug.set(record.slug, record);
  }
  if (bySlug.size === 0) return;
  const tasks = await runtime.store.listTasks();
  for (const [slug, record] of bySlug) {
    const task = tasks.find((candidate) => candidate.slug === slug);
    if (task === undefined || task.nogit === true) continue;
    let ensured: Awaited<ReturnType<typeof ensureTaskWorktree>>;
    try {
      ensured = await ensureTaskWorktree(runtime, task);
    } catch (err) {
      logger.warn(
        `[factory] could not prepare the worktree of ${slug} for recovery: ${String(err)}`,
      );
      continue;
    }
    if (ensured.error !== undefined) {
      logger.warn(
        `[factory] could not prepare the worktree of ${slug} for recovery: ${String(ensured.error)}`,
      );
      continue;
    }
    const conflictDetails = await recoveredWorktreeConflict(ensured);
    if (conflictDetails.length > 0) {
      logger.warn(
        `[factory] could not commit recovered turn of ${slug}: refusing to commit a worktree with ${conflictDetails.join("; ")}`,
      );
      continue;
    }
    const result = await commitStep(
      runtime,
      { iteration: record.iteration, slug, round: record.round },
      ensured.path,
      `factory: ${slug} commit recovered turn`,
    );
    if (result.cause !== undefined)
      logger.warn(
        `[factory] could not commit recovered turn of ${slug}: ${formatCause(result.cause)}`,
      );
  }
}

async function settleRecords(
  runtime: KernelRuntime,
  os?: OwnerLivenessOs,
): Promise<SettledRecords> {
  const { store } = runtime;
  const steps = ingestionStepIds(runtime);
  return closeUnendedRecords(store, {
    closedBy: "recovery",
    sealEnded: true,
    skipSelfOwnedSteps: PREFLIGHT_STEPS,
    ownerOs: os ?? hostOs(),
    adoptOutcome: (record) => deliveredIngestionOutcome(runtime, steps, record),
  });
}

/**
 * Reconciles unended records on disk not tracked by `activeSlugs`: under the
 * goal lock no other launch runs, so each is an orphan from a dead launch and
 * is closed as `infra: crash` before dispatch derives from the records.
 */
export async function reconcileInFlightRecords(
  runtime: KernelRuntime,
  activeSlugs: ReadonlySet<string>,
  records: StepRecord[],
  os?: OwnerLivenessOs,
): Promise<{ records: StepRecord[] }> {
  const unended = records.filter(
    (rec) =>
      rec.endedAt === undefined &&
      rec.owner?.launchId !== currentLaunchId() &&
      (rec.slug === undefined || !activeSlugs.has(rec.slug)),
  );
  if (unended.length === 0) return { records };
  await closeUnendedRecords(runtime.store, {
    closedBy: "dispatch",
    sealEnded: false,
    skipSlugs: activeSlugs,
    skipSelfOwned: true,
    ownerOs: os ?? hostOs(),
  });
  return { records: await runtime.store.listRecords() };
}

/**
 * Startup recovery under the goal lock: orphan records first, then the stable
 * checkout (removes stale task worktrees, keeps an interrupted agent turn's
 * tree, resets a half-finished merge) and the summaries missing from
 * iterations that were killed.
 */
export async function recoverLaunch(
  runtime: KernelRuntime,
  os?: OwnerLivenessOs,
): Promise<number> {
  let phaseStart = performance.now();
  const settled = await settleRecords(runtime, os);
  const settleMs = performance.now() - phaseStart;
  phaseStart = performance.now();
  const restored = await restorePendingTurnSnapshots(
    runtime,
    settled.closedRecords,
  );
  if (restored.length > 0)
    logger.warn(
      `[factory] recovery restored tentative PM files: ${restored.join(", ")}`,
      { stage: "pending-snapshot" },
    );
  const pmPendingMs = performance.now() - phaseStart;
  phaseStart = performance.now();
  await commitInterruptedTrees(runtime, settled.closedRecords);
  const treesMs = performance.now() - phaseStart;
  phaseStart = performance.now();
  await prepareIntegrationCheckout(runtime);
  const checkoutMs = performance.now() - phaseStart;
  phaseStart = performance.now();
  await backfillSummaries(runtime);
  const summariesMs = performance.now() - phaseStart;
  logger.info(
    `[factory] recovery phases: settle=${Math.round(settleMs)}ms pm-pending=${Math.round(pmPendingMs)}ms trees=${Math.round(treesMs)}ms checkout=${Math.round(checkoutMs)}ms summaries=${Math.round(summariesMs)}ms`,
  );
  if (settled.closed > 0)
    logger.warn(
      `[factory] recovery closed ${settled.closed} interrupted record(s): ${settled.adopted} adopted from a delivered outcome, ${settled.closed - settled.adopted} as infra: crash`,
    );
  return settled.closed;
}
