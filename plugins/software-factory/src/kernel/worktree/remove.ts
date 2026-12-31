/** Removing worktree trees, pruning their registrations and discarding a failed creation. */

import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../core/fs-retry.js";
import { git } from "../../core/git/exec.js";
import type { Repo } from "../../core/git/repo.js";
import { hostOs } from "../../core/os/index.js";
import type { LockingProcess } from "../../core/os/types.js";
import { errorMessage } from "../../core/text.js";
import { reapGateProcesses } from "../gates.js";

function describeLockingProcess(holder: LockingProcess): string {
  return `pid ${holder.pid}${holder.appName ? ` (${holder.appName})` : ""} holding ${holder.lockedPath}`;
}

function formatHolders(holders: readonly LockingProcess[]): string {
  if (holders.length === 0) return "no holder could be identified";
  return holders.map(describeLockingProcess).join(", ");
}

/** A worktree tree still stands because a live process is holding files in it. */
export class WorktreeRemovalLockedError extends Error {
  readonly wt: string;
  readonly holders: readonly LockingProcess[];

  constructor(wt: string, holders: readonly LockingProcess[], cause?: unknown) {
    const holderText = formatHolders(holders);
    const causeMessage =
      cause === undefined || cause === null ? "" : `: ${errorMessage(cause)}`;
    super(
      holders.length === 0
        ? `could not remove worktree ${wt}: ${holderText}${causeMessage}`
        : `could not remove worktree ${wt}: locked by ${holderText}${causeMessage}`,
      { cause },
    );
    this.name = "WorktreeRemovalLockedError";
    this.wt = wt;
    this.holders = holders;
  }

  holderText(): string {
    return formatHolders(this.holders);
  }
}

/** Files left in a worktree tree, capped so a huge tree stays cheap to scan. */
function remainingFiles(wt: string): string[] {
  const files: string[] = [];
  const stack: string[] = [wt];
  while (stack.length > 0 && files.length < 512) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= 512) break;
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryPath);
      } else {
        files.push(entryPath);
      }
    }
  }
  return files;
}

/** The processes holding files in `wt`, if the host OS can identify them. */
function worktreeLockedError(
  wt: string,
  cause: unknown,
): WorktreeRemovalLockedError {
  let holders: LockingProcess[] = [];
  try {
    holders = hostOs().lockingProcesses?.([wt, ...remainingFiles(wt)]) ?? [];
  } catch {
    holders = [];
  }
  return new WorktreeRemovalLockedError(wt, holders, cause);
}

/**
 * One removal attempt: git first, then a best-effort rm of whatever git
 * left behind. Returns the rm failure, if any, so the caller can report
 * what actually kept the tree standing.
 */
async function deleteWorktreeTree(
  wt: string,
  gitRemove: () => Promise<unknown>,
  attempts?: number,
): Promise<unknown> {
  await gitRemove();
  if (!fs.existsSync(wt)) return undefined;
  try {
    removeTreeSync(wt, attempts);
    return undefined;
  } catch (err) {
    return err;
  }
}

/**
 * Removes a worktree tree, reaping gate processes with a forced scan and
 * retrying once when the first attempt leaves the tree standing (a gate
 * process found only by scanning may be holding its files). If the tree
 * still stands, throws a WorktreeRemovalLockedError naming the holders.
 */
async function removeTreeWithRetry(
  wt: string,
  gitRemove: () => Promise<unknown>,
): Promise<void> {
  let failure = await deleteWorktreeTree(wt, gitRemove, 1);
  if (!fs.existsSync(wt)) return;
  try {
    await reapGateProcesses(wt, { forceScan: true });
  } catch (err) {
    failure ??= err;
  }
  failure = (await deleteWorktreeTree(wt, gitRemove)) ?? failure;
  if (fs.existsSync(wt)) {
    failure ??= new Error(`worktree tree still exists at ${wt}`);
    throw worktreeLockedError(wt, failure);
  }
}

export async function pruneSweptWorktrees(repoRoot: string): Promise<void> {
  await git(repoRoot, ["worktree", "prune"], { allowFail: true });
}

export async function removeWorktree(
  repo: Repo,
  repoRoot: string,
  wt: string,
): Promise<void> {
  await reapGateProcesses(wt, { forceScan: true });
  await removeTreeWithRetry(wt, async () => {
    await repo.writeLock.runExclusive(async () => {
      await git(repoRoot, ["worktree", "remove", "--force", wt], {
        allowFail: true,
      });
    });
  });
  // The fs.rm fallback can orphan `.git/worktrees` metadata when
  // `git worktree remove` refused; prune clears registrations whose tree
  // is gone, so no caller needs a batch prune after this removal.
  await pruneSweptWorktrees(repoRoot);
}

export async function discardCreatedWorktree(
  repoRoot: string,
  wtPath: string,
): Promise<void> {
  await reapGateProcesses(wtPath, { forceScan: true });
  await removeTreeWithRetry(wtPath, async () => {
    await git(repoRoot, ["worktree", "remove", "--force", wtPath], {
      allowFail: true,
    });
  });
  await pruneSweptWorktrees(repoRoot);
}
