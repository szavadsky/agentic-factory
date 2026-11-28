/** The folder store's base: goal paths, goal-dir IO, the kernel write ledger and backend persistence. */

import fs from "node:fs";
import path from "node:path";
import { AsyncMutex } from "../../core/mutex.js";
import {
  readText,
  readYaml,
  writeTextAtomic,
  writeYamlAtomic,
} from "../../core/records/io.js";
import type {
  ArtifactRef,
  DeclaredWrite,
  TaskTypeDefinition,
} from "../types.js";
import type { ArtifactWriter } from "./types.js";

export function isENOENT(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}

/** Record areas that predate the shared records root; migrated on open. */
const LEGACY_RECORD_AREA = "records" as const;
const LEGACY_LOG_AREA = "logs" as const;

/** Marker naming the goal a records directory belongs to. */
const RECORDS_GOAL_FILE = "goal.yaml";

/** True when the path exists; false only for ENOENT. */
async function exists(file: string): Promise<boolean> {
  try {
    await fs.promises.access(file);
    return true;
  } catch (err) {
    if (isENOENT(err)) return false;
    throw err;
  }
}

/** True when the path exists and is a directory; false only for ENOENT. */
async function isDirectory(file: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(file)).isDirectory();
  } catch (err) {
    if (isENOENT(err)) return false;
    throw err;
  }
}

/** Removes a file or directory tree; an absent path is not an error. */
async function removePath(file: string): Promise<void> {
  await fs.promises.rm(file, { recursive: true, force: true });
}

/** The entries of a directory, or undefined when it is already gone. */
async function readArea(dir: string): Promise<fs.Dirent[] | undefined> {
  try {
    return await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isENOENT(err)) return undefined;
    throw err;
  }
}

/** Moves one path, copying across filesystems (EXDEV). */
async function movePath(source: string, target: string): Promise<void> {
  try {
    await fs.promises.rename(source, target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    await fs.promises.cp(source, target, { recursive: true });
    await removePath(source);
  }
}

/** One entry of an area migration: recurse on a shared directory, else target wins. */
async function migrateEntry(
  source: string,
  target: string,
  isDir: boolean,
): Promise<void> {
  if (isDir && (await isDirectory(target))) {
    await migrateArea(source, target);
    return;
  }
  if (await exists(target)) {
    await removePath(source);
    return;
  }
  await movePath(source, target);
}

/** Drops an emptied migration source. */
async function removeEmptyDir(dir: string): Promise<void> {
  try {
    await fs.promises.rmdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw err;
  }
}

/**
 * Moves the contents of `from` onto `to`, entry by entry, then drops `from`
 * once it is empty. An existing target wins: the legacy entry is removed
 * rather than merged.
 */
async function migrateArea(from: string, to: string): Promise<void> {
  if (path.resolve(from) === path.resolve(to)) return;
  const entries = await readArea(from);
  if (entries === undefined) return;
  await fs.promises.mkdir(to, { recursive: true });
  for (const entry of entries) {
    await migrateEntry(
      path.join(from, entry.name),
      path.join(to, entry.name),
      entry.isDirectory(),
    );
  }
  await removeEmptyDir(from);
}

/**
 * Resolves the goal directory a records directory belongs to. The marker
 * written at layout time wins; an older layout without one falls back to the
 * parent of a directory named `records`.
 */
export async function recordsGoalDir(
  recordsDir: string,
): Promise<string | undefined> {
  const marker = path.join(recordsDir, RECORDS_GOAL_FILE);
  if (await exists(marker)) {
    const doc = (await readYaml(marker)) as { goalDir?: unknown };
    if (typeof doc?.goalDir !== "string") {
      throw new Error(`Malformed ${RECORDS_GOAL_FILE} in ${recordsDir}`);
    }
    return doc.goalDir;
  }
  return path.basename(recordsDir) === LEGACY_RECORD_AREA
    ? path.dirname(recordsDir)
    : undefined;
}

/** Subclasses add one artifact area each; the final class installs them all. */
export abstract class FolderStoreCore {
  readonly goalDir: string;
  readonly tasksDir: string;
  /** Kernel record directory; outside the goal's artifact tree. */
  readonly recordsDir: string;
  readonly mailboxDir: string;
  readonly iterationsDir: string;
  /** Directory holding all goals; its `.gitignore` keeps records out of git. */
  protected readonly artifactRoot?: string;
  /** Backend persistence; absent is the plain gitignored folder backend. */
  protected readonly writer?: ArtifactWriter;
  /** Process task types; a file naming one resolves its flow and kind here. */
  protected readonly taskTypes: Record<string, TaskTypeDefinition>;
  /** Concurrent dispatches allocate sequence numbers; one allocator per store. */
  protected readonly seqLock = new AsyncMutex();
  /** Goal-dir writes declared by the kernel, so containment can tell them from a turn's. */
  protected readonly writes: DeclaredWrite[] = [];

  protected constructor(
    goalDir: string,
    artifactRoot: string | undefined,
    taskTypes: Record<string, TaskTypeDefinition>,
    recordsDir: string | undefined,
    writer?: ArtifactWriter,
  ) {
    this.goalDir = goalDir;
    this.tasksDir = path.join(goalDir, "tasks");
    this.recordsDir = recordsDir ?? path.join(goalDir, "records");
    this.mailboxDir = path.join(goalDir, "mailbox");
    this.iterationsDir = path.join(goalDir, "iterations");
    this.artifactRoot = artifactRoot;
    this.writer = writer;
    this.taskTypes = taskTypes;
  }

  protected async persist(): Promise<void> {
    if (!this.writer) return;
    await this.writer.commit(path.basename(this.goalDir));
  }

  pathOf(ref: ArtifactRef): string {
    const root =
      ref.area === "records"
        ? this.recordsDir
        : ref.area === "tasks"
          ? this.tasksDir
          : ref.area === "mailbox"
            ? this.mailboxDir
            : ref.area === "iterations"
              ? this.iterationsDir
              : this.goalDir;
    return ref.rel === undefined || ref.rel === ""
      ? root
      : path.join(root, ref.rel);
  }

  async localPath(ref: ArtifactRef): Promise<string> {
    const file = this.pathOf(ref);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    return file;
  }

  async ensureLayout(): Promise<void> {
    await this.writer?.prepare();
    await this.migrateLegacyAreas();
    await Promise.all([
      fs.promises.mkdir(this.tasksDir, { recursive: true }),
      fs.promises.mkdir(this.recordsDir, { recursive: true }),
      fs.promises.mkdir(path.join(this.mailboxDir, "inbox"), {
        recursive: true,
      }),
      fs.promises.mkdir(path.join(this.mailboxDir, "processed"), {
        recursive: true,
      }),
      fs.promises.mkdir(path.join(this.mailboxDir, "outbox"), {
        recursive: true,
      }),
      fs.promises.mkdir(this.iterationsDir, { recursive: true }),
    ]);
    // Name the goal in the records root so `factory validate` can resolve an
    // outcome path back to its goal without walking the artifact tree.
    await writeYamlAtomic(path.join(this.recordsDir, RECORDS_GOAL_FILE), {
      goal: path.basename(this.goalDir),
      goalDir: this.goalDir,
    });
    await this.ensureArtifactIgnore();
    await this.persist();
  }

  /**
   * Older layouts kept record and log areas beside the goal. Move each under
   * the records root so a store opened on an old goal finds its history in the
   * new place.
   */
  private async migrateLegacyAreas(): Promise<void> {
    if (
      path.resolve(this.recordsDir) ===
      path.resolve(path.join(this.goalDir, LEGACY_RECORD_AREA))
    ) {
      return;
    }
    await migrateArea(
      path.join(this.goalDir, LEGACY_RECORD_AREA),
      this.recordsDir,
    );
    await migrateArea(
      path.join(this.goalDir, LEGACY_LOG_AREA),
      path.join(this.recordsDir, LEGACY_LOG_AREA),
    );
  }

  /**
   * Goal records are not repository content (KERNEL0 §5). A local `.gitignore`
   * at the artifact root makes a stray `git add` skip every goal directory;
   * never replaces an existing file and never writes into a git root.
   */
  private async ensureArtifactIgnore(): Promise<void> {
    const root = this.artifactRoot;
    if (!root) return;
    if (fs.existsSync(path.join(root, ".git"))) return;
    const ignore = path.join(root, ".gitignore");
    if (fs.existsSync(ignore)) return;
    await fs.promises.mkdir(root, { recursive: true });
    await fs.promises.writeFile(
      ignore,
      "# Factory goal records live here; keep them out of the repository.\n*\n",
      "utf8",
    );
  }

  async readFile(rel: string): Promise<string | null> {
    return this.readOptional(path.join(this.goalDir, rel));
  }

  /**
   * Declares a goal-dir write before its bytes land and stamps its end when
   * the attempt settles. A declaration is the kernel's claim on the path: a
   * change the ledger explains is never the turn's, and a change it does not
   * explain still is.
   */
  protected declare(rel: string): DeclaredWrite {
    const write: DeclaredWrite = { rel: rel.split(path.sep).join("/") };
    this.writes.push(write);
    return write;
  }

  declaredWrites(): readonly DeclaredWrite[] {
    return this.writes;
  }

  /**
   * A goal-dir write a turn will make on the kernel's behalf; see
   * `ArtifactStore.declareGoalWrite`.
   */
  declareGoalWrite(rel: string): DeclaredWrite {
    return this.declare(rel);
  }

  async writeFile(rel: string, text: string): Promise<void> {
    const write = this.declare(rel);
    try {
      await writeTextAtomic(path.join(this.goalDir, rel), text);
    } finally {
      write.endedAt = new Date().toISOString();
    }
    await this.persist();
  }

  async listDir(rel: string): Promise<string[]> {
    try {
      const entries = await fs.promises.readdir(path.join(this.goalDir, rel));
      return entries.sort();
    } catch (err) {
      if (isENOENT(err)) return [];
      throw err;
    }
  }

  protected async removeGoalFile(rel: string): Promise<void> {
    const write = this.declare(rel);
    try {
      await fs.promises.rm(path.join(this.goalDir, rel), { force: true });
    } finally {
      write.endedAt = new Date().toISOString();
    }
    await this.persist();
  }

  /** Reads an absolute path; null when absent. */
  protected async readOptional(file: string): Promise<string | null> {
    try {
      return await readText(file);
    } catch (err) {
      if (isENOENT(err)) return null;
      throw err;
    }
  }
}
