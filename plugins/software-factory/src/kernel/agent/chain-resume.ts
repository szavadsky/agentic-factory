/** Worktree state a fallback leg compares against, and the resume fragment it carries. */

import { branchStatus } from "../../core/git/status.js";
import { resumeNote } from "../flow-context.js";
import type { KernelRuntime } from "../types.js";
import type { GitTreeState } from "./types.js";

export async function gitTreeState(
  cwd: string,
): Promise<GitTreeState | undefined> {
  const state = await branchStatus(cwd);
  if (state === undefined || state.head === "HEAD") return undefined;
  return {
    head: state.head,
    status: state.entries
      .map((e) =>
        e.from === undefined
          ? `${e.code} ${e.path}`
          : `${e.code} ${e.from} -> ${e.path}`,
      )
      .join("\n"),
  };
}

/**
 * Whether a fallback tier continues work: the chain starts on a dirty tree,
 * the tree changed since the chain started, or the branch already carries
 * commits past the turn's base. A later chain in the same turn (repair,
 * rescue, overflow retry) starts after the earlier chain's edits, so its
 * starting dirt is continued work too.
 */
export async function worktreeEdited(
  cwd: string,
  base: string | undefined,
  start: GitTreeState | undefined,
): Promise<boolean> {
  if (start === undefined) return false;
  if (start.status.trim() !== "") return true;
  const current = await gitTreeState(cwd);
  if (current === undefined) return false;
  if (current.head !== start.head || current.status !== start.status)
    return true;
  return base !== undefined && current.head !== base;
}

/**
 * A fallback that continues edited work assesses the tree first. The note is
 * its own block so it never fuses with the ask's opening line; an ask that
 * already carries it (a relaunch) keeps its single copy.
 */
export function fallbackAsk(
  prompts: KernelRuntime["prompts"],
  ask: string,
  edited: boolean,
): string {
  if (!edited) return ask;
  const note = resumeNote(prompts, "fallback").trim();
  return note !== "" && !ask.includes(note) ? `${note}\n\n${ask}` : ask;
}
