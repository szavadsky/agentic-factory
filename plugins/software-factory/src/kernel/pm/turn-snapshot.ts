import fs from "node:fs";
import path from "node:path";
import { logger } from "../../core/logger.js";
import { writeTextAtomic } from "../../core/atomic-write.js";
import { errorMessage } from "../../core/text.js";
import { resolvePlan, type PlanScope } from "../plan-file.js";
import { absorbOtherWrites } from "../task-writer.js";
import type { KernelRuntime, StepRecord } from "../types.js";
import { restoreTurn } from "./reconcile.js";
import { pmScopeKey } from "./scope.js";
import type {
  PendingTurnKey,
  PlanSnapshot,
  PmScope,
  TurnSnapshot,
} from "./types.js";

/** Records-root directory holding one turn's start-of-turn task texts, by record seq. */
const SNAPSHOT_DIR = "pm-snapshots";

/**
 * Stores the task texts a PM turn started from, keyed by its record seq, so a
 * later `factory validate` of that record's outcome can judge the edits the
 * turn left against the files as they stood before it ran.
 */
export async function storeTurnSnapshot(
  runtime: KernelRuntime,
  seq: number,
  texts: Map<string, string>,
): Promise<void> {
  const dir = path.join(runtime.store.recordsDir, SNAPSHOT_DIR);
  await fs.promises.mkdir(dir, { recursive: true });
  absorbOtherWrites(texts);
  await writeTextAtomic(
    path.join(dir, `${seq}.json`),
    `${JSON.stringify(Object.fromEntries(texts), null, 2)}\n`,
  );
}

/**
 * The start-of-turn task texts stored for one record seq, or undefined when
 * the turn stored none (records written before snapshots existed).
 */
export async function readTurnSnapshot(
  recordsDir: string,
  seq: number,
): Promise<Map<string, string> | undefined> {
  const file = path.join(recordsDir, SNAPSHOT_DIR, `${seq}.json`);
  let text: string;
  try {
    text = await fs.promises.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  const parsed = JSON.parse(text) as Record<string, unknown>;
  return new Map(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/**
 * The start-of-turn task texts stored for the smallest record seq greater
 * than `seq`, or undefined when the snapshot directory or a later snapshot
 * is absent.
 */
export async function readNextTurnSnapshot(
  recordsDir: string,
  seq: number,
): Promise<Map<string, string> | undefined> {
  const dir = path.join(recordsDir, SNAPSHOT_DIR);
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  let next: number | undefined;
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    const candidate = Number(name.slice(0, -".json".length));
    if (candidate <= seq) continue;
    if (next === undefined || candidate < next) next = candidate;
  }
  if (next === undefined) return undefined;
  return readTurnSnapshot(recordsDir, next);
}

interface PendingTurnFile {
  iteration: number;
  round: number;
  scope: PmScope;
  plans: { scope: PlanScope; exists: boolean; text: string }[];
  tasks: Record<string, string>;
}

function pendingSnapshotPath(recordsDir: string, key: PendingTurnKey): string {
  const scopeSlug =
    key.scope.kind === "epic" ? encodeURIComponent(key.scope.epic) : "goal";
  return path.join(
    recordsDir,
    SNAPSHOT_DIR,
    `pending-i${key.iteration}-r${key.round}-${scopeSlug}.json`,
  );
}

/**
 * Persists a PM turn's pre-turn snapshot before the turn runs, so process
 * death mid-turn leaves the texts a restart needs to undo the tentative
 * files. Written atomically: a torn pending snapshot reads as malformed at
 * recovery and is cleared with a warning, never restored.
 */
export async function storePendingTurnSnapshot(
  runtime: KernelRuntime,
  key: PendingTurnKey,
  snapshot: TurnSnapshot,
): Promise<void> {
  const file: PendingTurnFile = {
    iteration: key.iteration,
    round: key.round,
    scope: key.scope,
    plans: snapshot.plans.map((before) => ({
      scope: before.plan.scope,
      exists: before.exists,
      text: before.text,
    })),
    tasks: Object.fromEntries(snapshot.tasks),
  };
  await writeTextAtomic(
    pendingSnapshotPath(runtime.store.recordsDir, key),
    `${JSON.stringify(file, null, 2)}\n`,
  );
}

/** Drops a pending snapshot once its turn settled in this process. */
export async function clearPendingTurnSnapshot(
  runtime: KernelRuntime,
  key: PendingTurnKey,
): Promise<void> {
  await fs.promises.rm(pendingSnapshotPath(runtime.store.recordsDir, key), {
    force: true,
  });
}

function validPendingScope(scope: unknown): boolean {
  if (scope === null || typeof scope !== "object" || Array.isArray(scope)) {
    return false;
  }
  const value = scope as Record<string, unknown>;
  if (value.kind === "goal") {
    return true;
  }
  return (
    value.kind === "epic" &&
    typeof value.epic === "string" &&
    value.epic.length > 0
  );
}

function validPendingPlan(entry: unknown): boolean {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    return false;
  }
  const value = entry as Record<string, unknown>;
  return (
    validPendingScope(value.scope) &&
    typeof value.exists === "boolean" &&
    typeof value.text === "string"
  );
}

function readPendingTurnFile(raw: unknown): PendingTurnFile | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const value = raw as Record<string, unknown>;
  if (
    !Number.isInteger(value.iteration) ||
    !Number.isInteger(value.round) ||
    !validPendingScope(value.scope) ||
    !Array.isArray(value.plans) ||
    !value.plans.every(validPendingPlan) ||
    value.tasks === null ||
    typeof value.tasks !== "object" ||
    Array.isArray(value.tasks) ||
    !Object.values(value.tasks).every((text) => typeof text === "string")
  ) {
    return undefined;
  }
  return value as unknown as PendingTurnFile;
}

/**
 * Settles pending PM snapshots left by a dead launch. A pending snapshot
 * whose turn record recovery just closed was never accepted — the turn
 * cannot have been accepted while still running — so its tentative task
 * and plan files roll back to the pre-turn texts. Every other pending
 * file (its record ended, or no record ever started) is cleared without
 * touching files: committed outcomes stay authoritative. Returns the
 * restored goal-relative files.
 */
export async function restorePendingTurnSnapshots(
  runtime: KernelRuntime,
  closedRecords: readonly StepRecord[],
): Promise<string[]> {
  const dir = path.join(runtime.store.recordsDir, SNAPSHOT_DIR);
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const restored: string[] = [];
  for (const name of names.sort()) {
    if (!name.startsWith("pending-") || !name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    let pending: PendingTurnFile | undefined;
    try {
      pending = readPendingTurnFile(
        JSON.parse(await fs.promises.readFile(file, "utf8")) as unknown,
      );
    } catch (err) {
      logger.warn(
        `[factory] recovery pending PM snapshot ${name} unreadable (stage: pending-snapshot): ${errorMessage(err)}`,
      );
    }
    if (pending === undefined) {
      await fs.promises.rm(file, { force: true });
      continue;
    }
    const scopeKey = pmScopeKey(pending.scope);
    const matches = closedRecords.some(
      (record) =>
        record.step === "pm" &&
        record.iteration === pending.iteration &&
        record.round === pending.round &&
        (record.architect ?? "") === scopeKey,
    );
    if (matches) {
      const snapshot: TurnSnapshot = {
        plans: pending.plans.map(
          (before): PlanSnapshot => ({
            plan: resolvePlan(runtime.store.goalDir, before.scope),
            exists: before.exists,
            text: before.text,
          }),
        ),
        tasks: new Map(
          Object.entries(pending.tasks).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        ),
      };
      const result = await restoreTurn(runtime, snapshot);
      restored.push(
        ...result.plans,
        ...result.tasks.map((slug) => `tasks/${slug}.md`),
      );
    }
    await fs.promises.rm(file, { force: true });
  }
  return restored.sort();
}
