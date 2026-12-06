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

import type { ArchivedTask, ArchiveReport } from "./context-archive-types.js";
import { terminalFactFromRecords } from "./derive-task-facts.js";
import { TaskFileError } from "./tasks.js";
import type {
  ArtifactStore,
  StepRecord,
  TaskFile,
  TaskStatus,
} from "./types.js";

export type { ArchivedTask, ArchiveReport };

/** Goal-relative directory holding archived originals; outside `tasks/`. */
export const ARCHIVE_TASKS_REL = "archive/tasks";

/** First line of an archived stub body; a rerun leaves such files alone. */
export const ARCHIVED_MARKER = "Archived at iteration";

const ARCHIVABLE: ReadonlySet<TaskStatus> = new Set([
  "merged",
  "finished",
  "cancelled",
]);

/** One archived stub: frontmatter kept, body replaced by the archive summary. */
export function archiveSummaryStub(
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
    await store.writeTask(archiveSummaryStub(task, fact, iteration));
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
