/**
 * Ownership proof for factory scratch dirs under a shared temp root: the
 * creator stamps itself into the dir it just made, and a sweeper may reclaim
 * the dir only when that stamp proves the owner gone. The record is the
 * stub-owner shape — pid plus the host start token for that pid — read
 * through the same Os seam, so a reused pid is told from the live owner and
 * an unverifiable stamp is surfaced instead of guessed at. A factory-like
 * basename alone proves nothing: another user, or another program, may own
 * a `factory-*` dir under system temp.
 */

import fs from "node:fs";
import path from "node:path";
import { errorMessage } from "./text.js";
import type {
  ScratchLiveness,
  ScratchOwner,
  ScratchVerdict,
} from "./scratch-owner-types.js";
export type {
  ScratchLiveness,
  ScratchOwner,
  ScratchVerdict,
} from "./scratch-owner-types.js";

/** The file a scratch creator stamps its ownership record into. */
export const SCRATCH_OWNER_FILE = ".factory-scratch-owner.json";

const ownStarts = new WeakMap<
  object,
  { pid: number; start: string | undefined }
>();

/**
 * This process's start token, read once per liveness seam: it cannot change
 * while the process lives, and on Windows each read spawns a host query.
 */
function ownStartToken(
  liveness: Pick<ScratchLiveness, "processStartTime">,
): string | undefined {
  const cached = ownStarts.get(liveness);
  if (cached?.pid === process.pid) return cached.start;
  const start = liveness.processStartTime(process.pid);
  ownStarts.set(liveness, { pid: process.pid, start });
  return start;
}

/** Stamps `dir` as owned by this process; the creator calls it right after mkdtemp. */
export function stampScratchOwner(
  dir: string,
  liveness: Pick<ScratchLiveness, "processStartTime">,
): void {
  const start = ownStartToken(liveness);
  const owner: ScratchOwner =
    start === undefined ? { pid: process.pid } : { pid: process.pid, start };
  fs.writeFileSync(
    path.join(dir, SCRATCH_OWNER_FILE),
    JSON.stringify(owner, null, 2) + "\n",
  );
}

/** Whether a stamp read failure means the stamp is absent or its dir unsearchable. */
function stampUnreadableAsForeign(stampPath: string, err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") return true;
  if (code !== "EACCES" && code !== "EPERM") return false;
  try {
    fs.lstatSync(stampPath);
    return false;
  } catch (lstatErr) {
    const lstatCode = (lstatErr as NodeJS.ErrnoException).code;
    return (
      lstatCode === "EACCES" ||
      lstatCode === "EPERM" ||
      lstatCode === "ENOENT" ||
      lstatCode === "ENOTDIR"
    );
  }
}

/** The stamped owner in `dir`, or why the stamp cannot be trusted. */
function readScratchOwner(
  dir: string,
): { owner: ScratchOwner } | { verdict: "foreign" } | { reason: string } {
  const stampPath = path.join(dir, SCRATCH_OWNER_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(stampPath, "utf8");
  } catch (err) {
    if (stampUnreadableAsForeign(stampPath, err)) {
      return { verdict: "foreign" };
    }
    return { reason: `ownership claim unreadable: ${errorMessage(err)}` };
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (err) {
    return {
      reason: `ownership claim is not valid JSON: ${errorMessage(err)}`,
    };
  }
  if (typeof value !== "object" || value === null) {
    return { reason: "ownership claim names no owner" };
  }
  const { pid, start } = value as { pid?: unknown; start?: unknown };
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) {
    return { reason: "ownership claim names no valid owner pid" };
  }
  return {
    owner: typeof start === "string" && start !== "" ? { pid, start } : { pid },
  };
}

/**
 * Judges one scratch dir against its stamp. Only a stamp whose owner is
 * proven gone — dead, or alive only as a pid reuser under a different start
 * token — is abandoned. A live owner without a provable token match, and
 * any unreadable or malformed stamp, is uncertain: spared, never guessed.
 */
export function scratchVerdict(
  dir: string,
  liveness: ScratchLiveness,
): ScratchVerdict {
  const read = readScratchOwner(dir);
  if ("verdict" in read) return read;
  if ("reason" in read) return { verdict: "uncertain", reason: read.reason };
  const { owner } = read;
  if (!liveness.isProcessAlive(owner.pid)) return { verdict: "abandoned" };
  if (owner.start === undefined) {
    return {
      verdict: "uncertain",
      reason: `owner pid ${owner.pid} is alive but recorded no start token`,
    };
  }
  const start = liveness.processStartTime(owner.pid);
  if (start === undefined) {
    return {
      verdict: "uncertain",
      reason: `the host reports no start token for live owner pid ${owner.pid}`,
    };
  }
  return start === owner.start
    ? { verdict: "active" }
    : { verdict: "abandoned" };
}
