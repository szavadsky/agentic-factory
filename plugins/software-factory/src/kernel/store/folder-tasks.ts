/** The task area: listing, findings, sweep and turn-write restore. */

import fs from "node:fs";
import path from "node:path";
import { writeTextAtomic } from "../../core/atomic-write.js";
import { FILE_READ_CONCURRENCY, mapBounded } from "../../core/concurrency.js";
import { isENOENT } from "../../core/fs.js";
import { renameWithRetry } from "../../core/fs-retry.js";
import { AsyncMutex } from "../../core/mutex.js";
import { hostOs } from "../../core/os/index.js";
import { makeCause } from "../cause.js";
import {
  absorbOtherWrites,
  currentTaskWriter,
  recordTaskWrite,
} from "../task-writer.js";
import { parseTaskFile, renderTaskFile, TaskFileError } from "../tasks.js";
import type {
  StepRecord,
  TaskFile,
  TaskFileFinding,
  TaskStatus,
  TaskStore,
  TaskWriteOptions,
} from "../types.js";
import { FolderRecordStore } from "./folder-records.js";

export class FolderTaskStore extends FolderRecordStore {
  private readonly taskWriteLock = new AsyncMutex();

  protected taskArea(): TaskStore {
    return {
      dir: this.tasksDir,
      path: (slug) => path.join(this.tasksDir, `${slug}.md`),
      texts: () => this.taskTexts(),
      list: () => this.listTasks(),
      read: (slug) => this.readTask(slug),
      write: (task, opts) => this.writeTask(task, opts),
      writeText: (slug, text, opts) => this.writeTaskText(slug, text, opts),
      restore: (before) => this.restoreTasks(before),
      findings: () => this.scanTaskFindings(),
      sweep: (iteration) => this.sweepTasks(iteration),
    };
  }

  async listTasks(): Promise<TaskFile[]> {
    const tasks: TaskFile[] = [];
    for (const [slug, text] of await this.taskTexts()) {
      try {
        tasks.push(parseTaskFile(text, slug, this.taskTypes));
      } catch (err) {
        if (!(err instanceof TaskFileError)) throw err;
      }
    }
    return tasks.sort((a, b) => a.slug.localeCompare(b.slug));
  }

  listTasksSync(): TaskFile[] {
    const tasks: TaskFile[] = [];
    for (const [slug, text] of this.taskTextsSync()) {
      try {
        tasks.push(parseTaskFile(text, slug, this.taskTypes));
      } catch (err) {
        if (!(err instanceof TaskFileError)) throw err;
      }
    }
    return tasks.sort((a, b) => a.slug.localeCompare(b.slug));
  }

  private taskTextsSync(): Map<string, string> {
    let names: string[];
    try {
      names = fs
        .readdirSync(this.tasksDir)
        .filter((name) => name.endsWith(".md"));
    } catch (err) {
      if (isENOENT(err)) return new Map<string, string>();
      throw err;
    }
    const texts = new Map<string, string>();
    for (const name of names) {
      let text: string;
      try {
        text = fs.readFileSync(path.join(this.tasksDir, name), "utf8");
      } catch (err) {
        if (isENOENT(err)) continue;
        throw err;
      }
      texts.set(name.slice(0, -".md".length), text);
    }
    return texts;
  }

  private async taskTexts(): Promise<Map<string, string>> {
    const names = (await this.listDir("tasks")).filter((name) =>
      name.endsWith(".md"),
    );
    const read = await mapBounded(
      names,
      FILE_READ_CONCURRENCY,
      async (name) =>
        [
          name.slice(0, -".md".length),
          await this.readFile(`tasks/${name}`),
        ] as const,
    );
    const texts = new Map<string, string>();
    for (const [slug, text] of read) {
      if (text !== null) texts.set(slug, text);
    }
    return texts;
  }

  async scanTaskFindings(): Promise<TaskFileFinding[]> {
    const findings: TaskFileFinding[] = [];
    for (const [slug, text] of await this.taskTexts()) {
      try {
        parseTaskFile(text, slug, this.taskTypes);
      } catch (err) {
        if (!(err instanceof TaskFileError)) throw err;
        findings.push({
          slug,
          file: `tasks/${slug}.md`,
          kind: err.kind,
          reason: err.message,
        });
      }
    }
    return findings;
  }

  async sweepTasks(iteration: number): Promise<void> {
    const records = await this.listRecords();
    for (const finding of await this.scanTaskFindings()) {
      if (finding.kind !== "malformed") continue;
      const name = path.basename(finding.file);
      const taskRecords = records.filter((r) => r.slug === finding.slug);
      const status = taskRecords.some((r) => r.step === "merge")
        ? "merged"
        : taskRecords.some((r) => r.step === "finish")
          ? "finished"
          : taskRecords.some((r) => r.step === "cancel")
            ? "cancelled"
            : undefined;

      if (status) {
        await this.reportTerminalHistory(
          name,
          finding.slug,
          status,
          finding.reason,
          records,
          iteration,
        );
      } else {
        await this.quarantineTask(
          name,
          finding.slug,
          finding.reason,
          iteration,
        );
      }
    }
  }

  /**
   * An unreadable task file is moved out of `tasks/` and reported: one
   * half-written file must not wedge every launch that lists tasks. The file is
   * kept under `tasks/quarantine/` for the operator; a name already there gets
   * a numeric suffix rather than overwriting the earlier casualty.
   */
  private async quarantineTask(
    name: string,
    slug: string,
    reason: string,
    iteration: number,
  ): Promise<void> {
    const dir = path.join(this.tasksDir, "quarantine");
    await fs.promises.mkdir(dir, { recursive: true });
    const stem = name.slice(0, -".md".length);
    let target = path.join(dir, name);
    for (let copy = 2; fs.existsSync(target); copy++) {
      target = path.join(dir, `${stem}-${copy}.md`);
    }
    try {
      await renameWithRetry(path.join(this.tasksDir, name), target);
    } catch (err) {
      // A concurrent listing already quarantined it; nothing left to report.
      if (isENOENT(err)) return;
      throw err;
    }
    const destination = hostOs().repoPath(path.relative(this.goalDir, target));
    await this.appendRecord(
      {
        iteration,
        slug,
        step: "task-quarantine",
        round: 1,
        actor: "script",
      },
      {
        ok: false,
        cause: makeCause(
          "quarantine",
          `task file "${name}" quarantined at ${destination}: ${reason}`,
        ),
      },
    );
  }

  /**
   * A slug with a merged, finished or cancelled record keeps its broken file:
   * moving it would leave the terminal record with no file, and a later file
   * reusing the slug would inherit that record. Report it once so repeated
   * listings do not pile up records.
   */
  private async reportTerminalHistory(
    name: string,
    slug: string,
    status: TaskStatus,
    reason: string,
    records: StepRecord[],
    iteration: number,
  ): Promise<void> {
    const marker = `task file "${name}" is unreadable`;
    const alreadyReported = records.some(
      (record) =>
        record.step === "task-quarantine" &&
        record.cause?.kind === "quarantine" &&
        record.cause.detail.startsWith(marker),
    );
    if (alreadyReported) return;
    await this.appendRecord(
      {
        iteration,
        slug,
        step: "task-quarantine",
        round: 1,
        actor: "script",
      },
      {
        ok: false,
        cause: makeCause(
          "quarantine",
          `${marker}; left in tasks/ because its slug already has a terminal record (${status}): ${reason}`,
        ),
      },
    );
  }

  async readTask(slug: string): Promise<TaskFile | null> {
    const text = await this.readFile(`tasks/${slug}.md`);
    return text === null ? null : parseTaskFile(text, slug, this.taskTypes);
  }

  async writeTask(task: TaskFile, opts?: TaskWriteOptions): Promise<void> {
    await this.writeTaskText(task.slug, renderTaskFile(task), opts);
  }

  private async writeTaskText(
    slug: string,
    text: string,
    opts?: TaskWriteOptions,
  ): Promise<void> {
    await this.taskWriteLock.runExclusive(async () => {
      await this.writeTaskTextLocked(slug, text, opts?.writer);
    });
  }

  private async writeTaskTextLocked(
    slug: string,
    text: string,
    writer?: string,
  ): Promise<void> {
    await writeTextAtomic(path.join(this.tasksDir, `${slug}.md`), text);
    recordTaskWrite(this, slug, text, writer ?? currentTaskWriter());
    await this.persist();
  }

  /**
   * Restores the task files this writer changed, byte for byte, and deletes
   * the files it created. Writes by other writers since the snapshot are
   * absorbed first, so they survive the restore instead of being undone.
   * Names the slugs it put back.
   */
  private async restoreTasks(before: Map<string, string>): Promise<string[]> {
    return this.taskWriteLock.runExclusive(async () => {
      absorbOtherWrites(before);
      const changed = new Set<string>();
      for (const [slug, original] of before) {
        const now = await this.readFile(`tasks/${slug}.md`);
        if (now === original) continue;
        await this.writeTaskTextLocked(slug, original);
        changed.add(slug);
      }
      for (const name of await this.listDir("tasks")) {
        if (!name.endsWith(".md")) continue;
        const slug = name.slice(0, -".md".length);
        if (before.has(slug)) continue;
        await this.removeGoalFile(`tasks/${slug}.md`);
        changed.add(slug);
      }
      return [...changed].sort();
    });
  }

  /** Deletes a goal-relative file as a declared kernel write; absent is a no-op. */
}
