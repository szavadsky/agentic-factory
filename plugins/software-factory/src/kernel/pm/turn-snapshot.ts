import fs from "node:fs";
import path from "node:path";
import type { KernelRuntime } from "../types.js";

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
  texts: ReadonlyMap<string, string>,
): Promise<void> {
  const dir = path.join(runtime.store.recordsDir, SNAPSHOT_DIR);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(
    path.join(dir, `${seq}.json`),
    `${JSON.stringify(Object.fromEntries(texts), null, 2)}\n`,
    "utf8",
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
