/**
 * Sessions, logs, raw agent I/O, temp files and the goal's `STOP` sentinel are
 * never history. One rule serves both committers: the artifact store's writer
 * and every mechanical commit in a worktree, wherever the file was seeded.
 */
import { hostOs } from "../os/index.js";

const PRIVATE_COMPONENTS = new Set(["sessions", "logs", "raw"]);
const PRIVATE_BASENAMES = new Set(["STOP"]);
const PRIVATE_SUFFIX = /\.(jsonl|ndjson|log|tmp)$/;
const ATOMIC_TEMP_SUFFIX = /\.tmp\.\d+(?:\.\d+)?\.[a-z0-9]+$/i;

/** True for temp files and dirs created by the kernel's atomic writers. */
export function isTempArtifactName(name: string): boolean {
  return name.endsWith(".tmp") || ATOMIC_TEMP_SUFFIX.test(name);
}

/** True for a repo-relative path no commit may carry. */
export function isPrivateArtifact(rel: string): boolean {
  const parts = hostOs().repoPathParts(rel);
  if (parts.some((part) => PRIVATE_COMPONENTS.has(part))) return true;
  if (PRIVATE_BASENAMES.has(parts[parts.length - 1] ?? "")) return true;
  if (parts.some((part) => isTempArtifactName(part))) return true;
  return PRIVATE_SUFFIX.test(rel);
}

/** A commit whose staged paths include sessions, logs or raw agent I/O. */
export class PrivateArtifactError extends Error {
  constructor(readonly paths: readonly string[]) {
    super(
      `refusing to commit sessions, logs or raw agent I/O: ${paths.join(", ")}`,
    );
    this.name = "PrivateArtifactError";
  }
}
