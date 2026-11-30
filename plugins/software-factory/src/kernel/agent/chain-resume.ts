/** Worktree state a fallback leg compares against, and the resume fragment it carries. */

import { branchStatus } from "../../core/git/status.js";
import type { SessionRef, TurnResult } from "../../harness/types.js";
import { portable } from "../../harness/types.js";
import { resumeBlocker, resumeNote } from "../flow-context.js";
import type { KernelRuntime } from "../types.js";
import type { AgentTurnSpec, GitTreeState, Tier } from "./types.js";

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

/**
 * The session this leg runs on. A session the previous leg left and this
 * harness accepts continues; otherwise the turn's prior session (the one the
 * previous turn ended on, or a primary leg could not resume) is gated against
 * this leg's own harness and model, so a fallback that lands on the leg that
 * session belongs to resumes it. A refused leg's content never reaches the
 * next leg, and a session its own leg refused is not offered again.
 */
export async function legSession(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  tier: Tier,
  current: SessionRef | undefined,
  prior: SessionRef | undefined,
  previous: TurnResult | undefined,
): Promise<SessionRef | undefined> {
  if (
    current !== undefined &&
    portable(current.harness, tier.harness.id, runtime.configs.run.portability)
  )
    return current;
  if (prior === undefined || previous?.stop.kind === "refusal") return current;
  return (await resumeBlocker(runtime, tier, prior, spec.cwd)) === undefined
    ? prior
    : current;
}

/** The tree state a fallback compares against and the first leg's ask: a session the first leg cannot resume starts fresh with the resume fragment. */
export async function openChain(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  fromIndex: number,
  ask: string,
  chainSession: SessionRef | undefined,
  dropped: SessionRef | undefined,
): Promise<{ startState: GitTreeState | undefined; tierAsk: string }> {
  const droppedSession =
    dropped !== undefined ||
    (chainSession !== undefined &&
      !portable(
        chainSession.harness,
        spec.target.tiers[fromIndex]?.harness.id ?? chainSession.harness,
        runtime.configs.run.portability,
      ));
  const startState =
    spec.target.tiers.length > fromIndex + 1 || droppedSession
      ? await gitTreeState(spec.cwd)
      : undefined;
  if (!droppedSession) return { startState, tierAsk: ask };
  const edited = await worktreeEdited(spec.cwd, spec.meta.base, startState);
  return { startState, tierAsk: fallbackAsk(runtime.prompts, ask, edited) };
}
