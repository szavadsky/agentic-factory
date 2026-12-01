/** Steward result shapes and the attempt it tracks. */

import type { SessionRef } from "../../harness/types.js";
import type { Cause, Outcome } from "../types.js";

/**
 * A wave-end steward candidate. A `conflict` candidate owns a branch the
 * integration head must merge into — a parked merge conflict, or a base
 * conflict the branch could not take the head in through; `red-after-merge`
 * owns a branch whose gates are still red (the goal head the branch merges onto
 * is red, or the branch's own merged result is) and carries the gate log the
 * steward turn reads.
 */
export interface StewardCandidate {
  slug: string;
  kind: "conflict" | "red-after-merge";
  gateLogPath?: string;
}

/** One conflict candidate whose steward leg stopped on infra. */
export interface StewardDead {
  slug: string;
  /** The stop's cause verbatim: dispatch classifies it for the backoff. */
  cause: string;
  details?: string;
}

/**
 * A park the wave-end steward may attempt, in slug order, before its gate
 * evidence is read. `conflict` owns a branch the integration head must merge
 * into; `gates` waits on a red the head has to establish.
 */
export interface StewardPark {
  slug: string;
  kind: "conflict" | "gates";
}

export interface StewardResult {
  skipped: boolean;
  attempted: string[];
  landed: string[];
  unmerged: string[];
  /**
   * The unmerged candidates span more than one epic, or include goal-level
   * work: the conflict is the goal's, never one epic consult's.
   */
  crossEpic: boolean;
  /** The goal head was judged red and this wave's repairs did not land. */
  headStillRed: boolean;
  /**
   * Candidates whose leg stopped on infra. Dispatch books the fault against
   * the slug; the remaining candidates still ran.
   */
  dead: StewardDead[];
  cancelled?: boolean;
}

export interface StewardOptions {
  /**
   * Slugs whose infra fault has no live leg this pass: a fatal cause, spent
   * re-dispatches, or a backoff the loop will not spend (a drain or a stop
   * request). Their work waits for the next launch, so the steward skips them.
   */
  frozen?: ReadonlySet<string>;
}

export interface StewardAttempt {
  ok: boolean;
  cause?: Cause;
  infra?: { kind: "infra"; cause: string; details?: string };
  cancelled?: boolean;
  session?: SessionRef;
  outcome?: Outcome;
  agentTurn: boolean;
}

export type MergeAttempt =
  | { before: string; conflicts: string[] }
  | { before: string; result: StewardAttempt };

export type StewardCandidateOutcome =
  | { kind: "dead"; dead: StewardDead; session?: SessionRef }
  | { kind: "cancelled"; session?: SessionRef }
  | { kind: "landed"; session?: SessionRef }
  | { kind: "unmerged"; session?: SessionRef };
