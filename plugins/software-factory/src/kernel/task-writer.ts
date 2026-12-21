/** Provenance of task-file writes: a writer's turn judges and rolls back only its own edits. */

import { AsyncLocalStorage } from "node:async_hooks";

/** Writer id for kernel-owned task writes: concurrent writers a PM turn never owns. */
export const KERNEL_TASK_WRITER = "kernel";

/** Writer id of the PM route ladders. */
const PM_TASK_WRITER = "pm";

/** Writer id of boundary plan-check, plan-review and plan-return turns. */
const BOUNDARY_TASK_WRITER = "boundary";

const activeWriter = new AsyncLocalStorage<string>();

/** Runs `work` as one task writer; task-store writes inside carry that writer. */
function withTaskWriter<T>(writer: string, work: () => Promise<T>): Promise<T> {
  return activeWriter.run(writer, work);
}

/** Runs a PM ladder turn: its task-store writes are the PM writer's. */
export function withPmWriter<T>(work: () => Promise<T>): Promise<T> {
  return withTaskWriter(PM_TASK_WRITER, work);
}

/** Runs a boundary plan turn: its task-store writes are the boundary writer's. */
export function withBoundaryWriter<T>(work: () => Promise<T>): Promise<T> {
  return withTaskWriter(BOUNDARY_TASK_WRITER, work);
}

/** The writer a task-store write belongs to: the active scope, else the kernel. */
export function currentTaskWriter(): string {
  return activeWriter.getStore() ?? KERNEL_TASK_WRITER;
}

interface TaskWrite {
  seq: number;
  slug: string;
  text: string;
  writer: string;
}

interface TaskJournal {
  seq: number;
  /** Latest write per slug, per writer: the baseline another writer overlays. */
  latest: Map<string, Map<string, TaskWrite>>;
}

const journals = new WeakMap<object, TaskJournal>();

function journalFor(store: object): TaskJournal {
  let journal = journals.get(store);
  if (!journal) {
    journal = { seq: 0, latest: new Map() };
    journals.set(store, journal);
  }
  return journal;
}

/** Records one completed task-store write under its writer. */
export function recordTaskWrite(
  store: object,
  slug: string,
  text: string,
  writer = currentTaskWriter(),
): void {
  const journal = journalFor(store);
  const seq = ++journal.seq;
  let byWriter = journal.latest.get(slug);
  if (!byWriter) {
    byWriter = new Map();
    journal.latest.set(slug, byWriter);
  }
  byWriter.set(writer, { seq, slug, text, writer });
}

/** Current task-write sequence; a snapshot remembers it to find later writes. */
export function taskWriteMark(store: object): number {
  return journals.get(store)?.seq ?? 0;
}

interface TaskBaseline {
  store: object;
  writer: string;
  mark: number;
}

const baselines = new WeakMap<Map<string, string>, TaskBaseline>();

/** Binds a turn snapshot's task texts to its writer and starting write mark. */
export function registerTaskBaseline(
  tasks: Map<string, string>,
  store: object,
  mark = taskWriteMark(store),
): void {
  baselines.set(tasks, {
    store,
    writer: currentTaskWriter(),
    mark,
  });
}

/** The latest write by a writer other than `writer` after `mark`, if any. */
function latestOtherWrite(
  byWriter: Map<string, TaskWrite>,
  writer: string,
  mark: number,
): TaskWrite | undefined {
  let latest: TaskWrite | undefined;
  for (const write of byWriter.values()) {
    if (write.writer === writer || write.seq <= mark) continue;
    if (!latest || write.seq > latest.seq) latest = write;
  }
  return latest;
}

/**
 * Overlays every other writer's later task writes onto the snapshot, then
 * advances its mark: the snapshot holds the pre-edit state the active writer
 * is judged and rolled back against, and another writer's task is already in
 * it, so validation ignores it and rollback leaves it alone.
 */
export function absorbOtherWrites(tasks: Map<string, string>): void {
  const baseline = baselines.get(tasks);
  if (!baseline) return;
  const journal = journals.get(baseline.store);
  if (!journal) return;
  for (const [slug, byWriter] of journal.latest) {
    const latest = latestOtherWrite(byWriter, baseline.writer, baseline.mark);
    if (latest) tasks.set(slug, latest.text);
  }
  baseline.mark = journal.seq;
}
