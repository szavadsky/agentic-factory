/** Worktree state a fallback leg compares against, and the resume fragment it carries. */

import { branchStatus } from "../../core/git/status.js";
import type { SessionRef } from "../../harness/types.js";
import { resumeBlocker, resumeNote } from "../flow-context.js";
import type { KernelRuntime } from "../types.js";
import type { AgentTurnSpec, GitTreeState, Tier } from "./types.js";

async function gitTreeState(cwd: string): Promise<GitTreeState | undefined> {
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
 * Whether the worktree currently carries edits: a non-empty status, or a
 * head past the turn's base.
 */
export async function worktreeHasEdits(
  cwd: string,
  base: string | undefined,
): Promise<boolean> {
  const state = await gitTreeState(cwd);
  if (state === undefined) return false;
  if (state.status.trim() !== "") return true;
  return base !== undefined && state.head !== base;
}

/**
 * The trimmed note a fallback that continues edited work carries before
 * launch-folder rendering: it assesses the tree first, and is its own block so it never
 * fuses with the ask's opening line.
 */
export function fallbackNote(prompts: KernelRuntime["prompts"]): string {
  return resumeNote(prompts, "fallback").trim();
}

/**
 * Prepend `note` to a rendered ask; an ask that already carries it (a
 * relaunch) keeps its single copy. Dedupes against the rendered text, so
 * the caller prepends before any launch-folder rendering of the ask.
 */
export function withFallbackNote(ask: string, note: string): string {
  const text = note.trim();
  return text !== "" && !ask.includes(text) ? `${text}\n\n${ask}` : ask;
}

/**
 * The session this leg runs on. A session the previous leg left continues
 * only when it was recorded in this checkout and this harness accepts it;
 * otherwise the turn's prior session (the one the previous turn ended on, or a
 * primary leg could not resume) is gated against this leg's own harness,
 * model, and cwd, so a fallback that lands on the leg that session belongs to
 * resumes it. A refused leg's content never reaches the next leg, and the
 * prior session is not offered again after a refusal, even when the refusing
 * leg's fresh retry then ended infra without a session.
 */
export async function legSession(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  tier: Tier,
  current: SessionRef | undefined,
  prior: SessionRef | undefined,
  previousRefused: boolean,
): Promise<SessionRef | undefined> {
  if (
    current !== undefined &&
    (await resumeBlocker(runtime, tier, current, spec.cwd)) === undefined
  )
    return current;
  if (prior === undefined || previousRefused) return undefined;
  return (await resumeBlocker(runtime, tier, prior, spec.cwd)) === undefined
    ? prior
    : undefined;
}

/** Same harness session, possibly re-reported after a call refreshed it. */
function sameSession(
  a: SessionRef | undefined,
  b: SessionRef | undefined,
): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    a.harness === b.harness &&
    a.id === b.id
  );
}

/**
 * The prior session later legs may offer. A leg that refused the session it
 * resumed never offers it again, even when its fresh retry ended infra without
 * one or the session directory was removed after dispatch; the other sessions
 * of the turn stay untouched.
 */
export function priorAfterRefusal(
  resumed: SessionRef | undefined,
  refused: boolean,
  prior: SessionRef | undefined,
): SessionRef | undefined {
  return refused && sameSession(resumed, prior) ? undefined : prior;
}

/** The tree state a fallback compares against and whether the first leg starts on a dropped session: a session the first leg cannot resume starts fresh, and a dropped session reports whether the tree was edited so the caller can prepend the resume fragment per leg. */
export async function openChain(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  fromIndex: number,
  chainSession: SessionRef | undefined,
  dropped: SessionRef | undefined,
): Promise<{
  startState: GitTreeState | undefined;
  dropped: boolean;
  edited: boolean;
}> {
  const first = spec.target.tiers[fromIndex];
  const droppedSession =
    dropped !== undefined ||
    (chainSession !== undefined &&
      first !== undefined &&
      (await resumeBlocker(runtime, first, chainSession, spec.cwd)) !==
        undefined);
  const startState =
    spec.target.tiers.length > fromIndex + 1 || droppedSession
      ? await gitTreeState(spec.cwd)
      : undefined;
  if (!droppedSession) return { startState, dropped: false, edited: false };
  const edited = await worktreeEdited(spec.cwd, spec.meta.base, startState);
  return { startState, dropped: true, edited };
}
