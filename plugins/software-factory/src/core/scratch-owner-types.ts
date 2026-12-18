/**
 * The shapes scratch ownership verdicts are stated in; scratch-owner.ts
 * carries the stamp and the judgement.
 */

/** One scratch owner's proof: its pid and host start token, when readable. */
export interface ScratchOwner {
  pid: number;
  /** The host start token; absent when the creator could not read its own. */
  start?: string;
}

/** The liveness seam a verdict is read through; the host Os satisfies it. */
export interface ScratchLiveness {
  isProcessAlive(pid: number): boolean;
  processStartTime(pid: number): string | undefined;
}

/** What a sweep may conclude about one candidate dir. */
export type ScratchVerdict =
  /** The stamped owner is gone (dead, or its pid was reused): reclaimable. */
  | { verdict: "abandoned" }
  /** The stamped owner is the live process its token names: keep. */
  | { verdict: "active" }
  /** No stamp: nothing claims the dir is factory-owned. */
  | { verdict: "foreign" }
  /** A stamp exists but cannot be proven either way: spare, with evidence. */
  | { verdict: "uncertain"; reason: string };
