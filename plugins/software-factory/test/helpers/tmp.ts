import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isTransientFsError,
  removeTreeSync,
  renameSyncWithRetry,
} from "../../src/core/fs-retry.js";
import { hostOs } from "../../src/core/os/index.js";
import { stampScratchOwner } from "../../src/core/scratch-owner.js";
import { removeAtFileEnd } from "../setup/tmp-cleanup.js";
import { STUB_OWNERS, type StubOwner } from "./stub-owner.js";

function insideGitRepo(dir: string): boolean {
  let current = fs.realpathSync(dir);
  for (;;) {
    if (fs.existsSync(path.join(current, ".git"))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * The temp base with the test harness's normalization: os.tmpdir() inherits
 * TMPDIR, and head-guard, fixture and config-root checks break when TMPDIR
 * sits under `/.factory-runtime` or inside a git repository (such as a gate's
 * worktree-relative `.cache/gate`). Fall back to the host's own temp root
 * whenever the inherited dir is missing, factory-owned, or inside a git
 * checkout: never a shell `/tmp` path, which on Windows can land on the drive
 * root or in another task's checkout.
 */
export function tmpBase(): string {
  const rawTmp = os.tmpdir() ?? "";
  if (
    rawTmp &&
    fs.existsSync(rawTmp) &&
    !rawTmp.includes(".factory") &&
    !insideGitRepo(rawTmp)
  )
    return rawTmp;
  const native = hostOs().nativeTempRoot();
  fs.mkdirSync(native, { recursive: true });
  return native;
}

/** Write a file under a temp base, creating parent dirs. */
export function writeTmpFile(base: string, rel: string, content: string): void {
  const file = path.join(base, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

/**
 * A temp dir that is removed when the test file ends. The removal is
 * registered before the stamp, so a stamp write that fails (a full disk)
 * leaks nothing. The dir is stamped with its scratch owner right after
 * creation, so a dir orphaned by a crashed run can be reclaimed by the sweep.
 */
export function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpBase(), prefix));
  removeAtFileEnd(() => disposeTree(dir));
  stampScratchOwner(dir, hostOs());
  return dir;
}

/**
 * A temp path that does not exist yet; the caller creates it. Unstamped,
 * because `git worktree add` rejects a stamped non-empty dir, and a stamp
 * written after checkout would be an untracked file in the worktree.
 */
export function makeTmpPath(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpBase(), prefix));
  removeAtFileEnd(() => disposeTree(dir));
  fs.rmdirSync(dir);
  return dir;
}

/** Names the children still alive under a removal failure. */
function noteLiveChildren(error: unknown): void {
  if (!(error instanceof Error)) return;
  try {
    const children = (hostOs().processes() ?? [])
      .filter((proc) => proc.ppid === process.pid)
      .map((proc) => `${proc.pid}@${proc.startedAt}`);
    if (children.length > 0) {
      error.message += `; still-live direct children: ${children.join(", ")}`;
    }
  } catch {
    // Ignore: the original removal error is the failure to surface.
  }
}

/** Renames a still-locked root out of the way; false when it cannot. */
function moveAside(dir: string): boolean {
  const staleDir = `${dir}.stale-${process.pid}-${Date.now()}`;
  try {
    renameSyncWithRetry(dir, staleDir);
  } catch {
    return false;
  }
  try {
    removeTreeSync(staleDir, 1);
  } catch {
    // The contents are already gone; only the locked root shell may remain,
    // which temp sweeps and ephemeral CI runners reclaim.
  }
  return true;
}

/**
 * Disposes of a test's temp tree. The removal and its retry are the shared
 * ones; only the give-up is a test's own: a root still held past the bound is
 * moved aside, or left if empty, rather than failing the test.
 */
export function disposeTree(dir: string): void {
  try {
    removeTreeSync(dir);
  } catch (error) {
    if (!isTransientFsError(error)) throw error;
    noteLiveChildren(error);
    if (moveAside(dir)) return;
    try {
      if (fs.readdirSync(dir).length === 0) return;
    } catch {
      // Fall through to the original error.
    }
    throw error;
  }
}

/** The ownership records a stub appended; a missing file reads as none. */
function readStubRecords(file: string): StubOwner[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const records: StubOwner[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      // A torn append names no trusted pid; a live holder still surfaces when
      // the tree itself cannot be removed.
      continue;
    }
    if (typeof value !== "object" || value === null) continue;
    const { pid, start } = value as { pid?: unknown; start?: unknown };
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) continue;
    records.push(
      typeof start === "string" && start !== "" ? { pid, start } : { pid },
    );
  }
  return records;
}

/** How long a signalled stub may take to disappear before its removal is unresolved. */
const STUB_EXIT_DEADLINE_MS = 5_000;

/**
 * A killed stub whose parent is this process lingers as a zombie until
 * reaped, and the synchronous poll never yields the event loop to reap it,
 * so liveness alone never clears.
 */
function isZombie(pid: number): boolean {
  try {
    if (fs.existsSync("/proc")) {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const state = stat
        .slice(stat.lastIndexOf(")") + 1)
        .trim()
        .charAt(0);
      return state === "Z" || state === "X";
    }
    const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (result.error) return false;
    return (result.stdout ?? "").trim().startsWith("Z");
  } catch {
    return false;
  }
}

/**
 * Ends the stub invocations recorded in `dir` before removing it, so a
 * hanging stub cannot keep the tree locked. Each record carries the pid and
 * the host start token the stub read for itself; a pid is signalled only
 * while a fresh host read still reports that token, so a pid reuser is
 * spared and no stale number is ever signalled (design item 27). A live pid
 * whose token is missing or unreadable, or one that survives the signal, is
 * surfaced instead of guessed at; a mismatched token names a reuser, which
 * the cleanup leaves alone.
 */
export function removeStubTree(dir: string): void {
  const os = hostOs();
  const signalled: number[] = [];
  for (const record of readStubRecords(path.join(dir, STUB_OWNERS))) {
    if (record.pid === process.pid || !os.isProcessAlive(record.pid)) continue;
    if (record.start === undefined) {
      throw new Error(
        `stub cleanup: pid ${record.pid} is alive but recorded no start token; refusing an unproven kill`,
      );
    }
    const start = os.processStartTime(record.pid);
    if (start === undefined) {
      if (!os.isProcessAlive(record.pid)) continue;
      throw new Error(
        `stub cleanup: the host reports no start token for live pid ${record.pid}; refusing an unproven kill`,
      );
    }
    if (start !== record.start) continue;
    try {
      process.kill(record.pid, "SIGKILL");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ESRCH") throw error;
      continue;
    }
    if (!signalled.includes(record.pid)) signalled.push(record.pid);
  }

  const deadline = performance.now() + STUB_EXIT_DEADLINE_MS;
  for (const pid of signalled) {
    while (
      os.isProcessAlive(pid) &&
      !isZombie(pid) &&
      performance.now() < deadline
    ) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    if (os.isProcessAlive(pid) && !isZombie(pid)) {
      throw new Error(
        `stub cleanup: pid ${pid} survived SIGKILL; its removal is unresolved`,
      );
    }
  }

  disposeTree(dir);
}

export function tempPoolPaths(): { sessionsDir: string; goalDir: string } {
  const sessionsDir = makeTmp("quota-pools-");
  return { sessionsDir, goalDir: path.join(sessionsDir, "demo") };
}
