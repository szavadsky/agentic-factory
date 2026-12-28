/**
 * Sessions, logs, raw agent I/O, temp files, the goal's `STOP` sentinel and
 * the dashboard redirect page (carrying the launch's random access token) are
 * never history. One rule serves both committers: the artifact store's writer
 * and every mechanical commit in a worktree, wherever the file was seeded.
 */
import { hostOs } from "../os/index.js";

/** Goal-relative path of the local dashboard redirect HTML page rewritten on each launch. */
export const DASHBOARD_REDIRECT_REL_PATH = "dashboard-open.html";

const PRIVATE_COMPONENTS = new Set(["sessions", "logs", "raw"]);
const PRIVATE_BASENAMES = new Set(["STOP", DASHBOARD_REDIRECT_REL_PATH]);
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

/** A commit whose staged paths include sessions, logs, raw agent I/O or the dashboard redirect page. */
export class PrivateArtifactError extends Error {
  constructor(readonly paths: readonly string[]) {
    super(
      `refusing to commit private artifacts (sessions, logs, raw agent I/O, or dashboard redirect page): ${paths.join(", ")}`,
    );
    this.name = "PrivateArtifactError";
  }
}
