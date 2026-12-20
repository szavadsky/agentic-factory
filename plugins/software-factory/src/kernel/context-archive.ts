/**
 * The deterministic boundary archive of terminal task artefacts (FI-107).
 *
 * Merged, finished and cancelled task files leave agents' search paths: the
 * full original moves to `archive/tasks/<slug>.md` and `tasks/<slug>.md`
 * keeps a short summary stub (status, merge/finish commit, last state).
 * The move is idempotent — a stub already in place is left untouched — and
 * reversible: the original is never deleted, only moved, so history can be
 * read back explicitly through {@link readArchivedTaskText}. Status and
 * derive keep accounting for archived tasks through the append-only records,
 * which the archive never touches.
 */

import { reportsUsage } from "../harness/usage.js";
import { isCrashStop } from "./cause.js";
import type {
  ArchivedTask,
  ArchiveReport,
  ArchiveTurnBudget,
} from "./context-archive-types.js";
import { terminalFactFromRecords } from "./derive-task-facts.js";
import { iterationPackBytesOf } from "./record.js";
import { KERNEL_TASK_WRITER } from "./task-writer.js";
import { TaskFileError } from "./tasks.js";
import type {
  ArtifactStore,
  StepRecord,
  TaskFile,
  TaskStatus,
} from "./types.js";

export type { ArchivedTask, ArchiveReport, ArchiveTurnBudget };

/** Goal-relative directory holding archived originals; outside `tasks/`. */
export const ARCHIVE_TASKS_REL = "archive/tasks";

/** First line of an archived stub body; a rerun leaves such files alone. */
export const ARCHIVED_MARKER = "Archived at iteration";

/**
 * FI-107 baseline: cached input tokens of the pre-archive re-plan turn
 * (24.2M). Records carry no tool-call count, so the 152-call figure is not
 * re-measured.
 */
export const ARCHIVE_TURN_BASELINE_CACHED_INPUT = 24_200_000;

const ARCHIVABLE: ReadonlySet<TaskStatus> = new Set([
  "merged",
  "finished",
  "cancelled",
]);

/** One archived stub: frontmatter kept, body replaced by the archive summary. */
function archiveSummaryStub(
  task: TaskFile,
  fact: { status: TaskStatus; commit?: string },
  iteration: number,
): TaskFile {
  const commit = fact.commit ? `, commit ${fact.commit}` : "";
  const body = [
    `${ARCHIVED_MARKER} ${iteration}: ${fact.status}${commit}.`,
    "Summary kept in place; the full task is in `archive/tasks/` (do not read unless resolving history).",
  ].join("\n");
  return { ...task, body };
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Moves every terminal task file's original into the archive and replaces it
 * with a summary stub. Unreadable files are left for the task sweep; open
 * and parked tasks stay untouched. A rerun is a no-op.
 */
export async function archiveTerminalTasks(
  store: ArtifactStore,
  iteration: number,
): Promise<ArchiveReport> {
  const records = await store.listRecords();
  const texts = await store.tasks.texts();
  const liveBytesBefore = [...texts.values()].reduce(
    (sum, text) => sum + byteLength(text),
    0,
  );
  const archived: ArchivedTask[] = [];
  for (const [slug, text] of texts) {
    let task: TaskFile | null;
    try {
      task = await store.tasks.read(slug);
    } catch (err) {
      // The task sweep quarantines unreadable files; the archive never moves
      // a file it cannot parse.
      if (err instanceof TaskFileError) continue;
      throw err;
    }
    if (task === null) continue;
    if (task.body.startsWith(ARCHIVED_MARKER)) continue;
    const fact = terminalFactFromRecords(records, slug, task.kind);
    if (!fact || !ARCHIVABLE.has(fact.status)) continue;
    const archiveRel = `${ARCHIVE_TASKS_REL}/${slug}.md`;
    if ((await store.readFile(archiveRel)) === null) {
      await store.writeFile(archiveRel, text);
    }
    await store.writeTask(archiveSummaryStub(task, fact, iteration), {
      writer: KERNEL_TASK_WRITER,
    });
    archived.push({
      slug,
      status: fact.status,
      ...(fact.commit ? { commit: fact.commit } : {}),
    });
  }
  archived.sort((a, b) => a.slug.localeCompare(b.slug));
  const after = await store.tasks.texts();
  const liveBytesAfter = [...after.values()].reduce(
    (sum, text) => sum + byteLength(text),
    0,
  );
  return {
    archived,
    liveBytesBefore,
    liveBytesAfter,
    packBytes: await previousPackBytes(store, records, iteration),
    turnBudget: archiveTurnBudget(records, iteration),
    verdict: archiveVerdict(records, archived, liveBytesBefore, liveBytesAfter),
  };
}

/**
 * The verdict against the FI-107 baseline: live task bytes must shrink, and
 * each archived slug must still derive to its terminal status from records
 * alone (the archive removed no accounting).
 */
export function archiveVerdict(
  records: readonly StepRecord[],
  archived: readonly ArchivedTask[],
  liveBytesBefore: number,
  liveBytesAfter: number,
): ArchiveReport["verdict"] {
  if (archived.length > 0 && liveBytesAfter >= liveBytesBefore) return "reject";
  for (const entry of archived) {
    const fact = terminalFactFromRecords([...records], entry.slug);
    if (fact?.status !== entry.status) return "reject";
  }
  return "accept";
}

/** Goal-relative path of one boundary's archive report. */
export function archiveReportRel(iteration: number): string {
  return `archive/report-${iteration}.json`;
}

/**
 * The latest ended goal-architect turn with reported usage before `iteration`,
 * the re-plan turn the boundary measures. Epic subarchitects read their own
 * packs, so only the goal `architect` step counts; an in-flight turn has no
 * settled usage. A crashed/killed or zero-usage record is skipped, not measured.
 */
export function previousArchitectTurn(
  records: readonly StepRecord[],
  iteration: number,
): StepRecord | null {
  let best: StepRecord | null = null;
  for (const record of records) {
    if (record.step !== "architect" || record.endedAt === undefined) continue;
    if (record.iteration >= iteration) continue;
    if (hasCrashStop(record)) continue;
    if (!hasReportedUsage(record)) continue;
    if (
      best !== null &&
      (record.iteration < best.iteration ||
        (record.iteration === best.iteration && record.seq < best.seq))
    ) {
      continue;
    }
    best = record;
  }
  return best;
}

/**
 * Whether the record's turn died to a harness crash or external kill instead
 * of completing its re-plan read. Both mark an interrupted turn even when the
 * harness salvaged usage counters.
 */
function hasCrashStop(record: StepRecord): boolean {
  return isCrashStop(record.stop);
}

/**
 * Whether the record ended with a measured re-plan turn: present usage the
 * harness reported (non-zero counters), with a finite cached-input reading.
 * `tokensReported: false` marks a zero the harness never measured.
 */
function hasReportedUsage(record: StepRecord): boolean {
  const usage = record.usage;
  if (usage === undefined || usage.tokensReported === false) return false;
  if (typeof usage.cacheRead !== "number" || !Number.isFinite(usage.cacheRead))
    return false;
  return reportsUsage(usage);
}

/**
 * Bytes of the previous iteration's rendered pack, the context the measured
 * re-plan turn read. Falls back to that turn's recorded iteration-pack
 * measurement (or legacy `packBytes`), taken when the pack file existed, and
 * null when neither exists.
 */
async function previousPackBytes(
  store: ArtifactStore,
  records: readonly StepRecord[],
  iteration: number,
): Promise<number | null> {
  if (iteration > 1) {
    const pack = await store.iterations.read(iteration - 1, "context-pack.md");
    if (pack !== null) return byteLength(pack);
  }
  const turn = previousArchitectTurn(records, iteration);
  const measured = turn ? iterationPackBytesOf(turn) : undefined;
  return typeof measured === "number" && Number.isFinite(measured)
    ? measured
    : null;
}

/**
 * The re-plan turn's cached input against the FI-107 baseline: the previous
 * ended goal-architect turn with reported usage's `usage.cacheRead`.
 * Over-envelope rejects; no usable previous turn records "no baseline turn"
 * rather than a verdict. The turn budget itself stays deferred: this
 * measurement only reports, and a reject routes one architect concern.
 */
export function archiveTurnBudget(
  records: readonly StepRecord[],
  iteration: number,
): ArchiveTurnBudget {
  const baseline = ARCHIVE_TURN_BASELINE_CACHED_INPUT;
  const turn = previousArchitectTurn(records, iteration);
  if (turn === null) {
    return {
      status: "no-baseline-turn",
      cachedInputTokens: null,
      baselineCachedInputTokens: baseline,
      iteration: null,
      seq: null,
      detail: "no baseline turn",
    };
  }
  // `previousArchitectTurn` guarantees a finite reported reading.
  const cached = turn.usage?.cacheRead as number;
  if (cached > baseline) {
    return {
      status: "reject",
      cachedInputTokens: cached,
      baselineCachedInputTokens: baseline,
      iteration: turn.iteration,
      seq: turn.seq,
      detail: `turn budget reject: iteration ${turn.iteration} architect turn read ${cached} cached input tokens, over the 24.2M baseline`,
    };
  }
  return {
    status: "accept",
    cachedInputTokens: cached,
    baselineCachedInputTokens: baseline,
    iteration: turn.iteration,
    seq: turn.seq,
    detail: `turn budget accept: iteration ${turn.iteration} architect turn read ${cached} cached input tokens, within the 24.2M baseline`,
  };
}

/** Raw archived original for a slug, or null when it was never archived. */
export async function readArchivedTaskText(
  store: ArtifactStore,
  slug: string,
): Promise<string | null> {
  return store.readFile(`${ARCHIVE_TASKS_REL}/${slug}.md`);
}

/** Slugs with an archived original, sorted. */
export async function listArchivedTasks(
  store: ArtifactStore,
): Promise<string[]> {
  return (await store.listDir(ARCHIVE_TASKS_REL))
    .filter((name) => name.endsWith(".md"))
    .map((name) => name.slice(0, -".md".length))
    .sort((a, b) => a.localeCompare(b));
}
