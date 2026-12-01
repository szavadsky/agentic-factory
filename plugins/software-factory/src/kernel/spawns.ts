/** Child spawns read from a session's transcript directory. */

import fs from "node:fs";
import path from "node:path";
import type { SpawnRef } from "./record-types.js";

/** Bytes read from a child transcript to find its session header. */
const HEADER_BYTES = 128 * 1024;

/**
 * The agent definition omp records in a child transcript's `session_init`
 * header. A transcript without that header still names a real child, so its
 * kind stays unknown rather than dropping the spawn.
 */
function transcriptAgent(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(HEADER_BYTES);
    const read = fs.readSync(fd, buffer, 0, HEADER_BYTES, 0);
    for (const line of buffer.subarray(0, read).toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      let entry: any;
      try {
        entry = JSON.parse(line);
      } catch {
        // A transcript can end between two writes; only complete headers count.
        continue;
      }
      if (entry?.type !== "session_init") continue;
      return typeof entry.agent === "string" && entry.agent !== ""
        ? entry.agent
        : undefined;
    }
    return undefined;
  } catch {
    // The directory entry can outlive its file; a missing transcript is an
    // unread child, not a failed consult.
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * The direct child sessions of one session, from the transcript directory
 * named after the parent file (omp's layout, the one `subagentUsage` reads).
 * A child's own children live in a nested directory and must never flatten
 * into this level's spawns. A missing directory is no children; an unreadable
 * one throws.
 */
export function transcriptSpawns(sessionFile: string | undefined): SpawnRef[] {
  if (!sessionFile) return [];
  const dir = sessionFile.replace(/\.jsonl$/, "");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    // No directory is the normal case of a session that spawned nothing;
    // any other failure must reach the caller rather than read as "no children".
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map((entry) => {
      const transcript = path.join(dir, entry.name);
      return {
        name: entry.name.slice(0, -".jsonl".length),
        kind: transcriptAgent(transcript) ?? "unknown",
        transcript,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Adds spawns the live registry did not name. A spawn already recorded by name
 * or by transcript keeps its registry row; a transcript fills a missing ref.
 */
export function mergeSpawns(
  prior: readonly SpawnRef[] | undefined,
  next: readonly SpawnRef[],
): SpawnRef[] | undefined {
  if (next.length === 0) return prior === undefined ? undefined : [...prior];
  const merged = prior ? [...prior] : [];
  for (const spawn of next) {
    const index = merged.findIndex(
      (existing) =>
        existing.name === spawn.name ||
        (spawn.transcript !== undefined &&
          existing.transcript === spawn.transcript),
    );
    const existing = index >= 0 ? merged[index] : undefined;
    if (existing === undefined) {
      merged.push(spawn);
      continue;
    }
    const transcript = existing.transcript ?? spawn.transcript;
    merged[index] = {
      name: existing.name,
      kind: existing.kind,
      ...(transcript ? { transcript } : {}),
    };
  }
  return merged.length > 0 ? merged : undefined;
}
