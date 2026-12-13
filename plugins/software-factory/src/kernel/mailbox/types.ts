/** Steer, hold and scan shapes shared with the kernel. */

export interface Steer {
  id: string;
  /** File name inside mailbox/inbox; the steer's identity. */
  file: string;
  /** Goal-relative path, for prompts and the context pack. */
  relPath: string;
  text: string;
  /** Content hash: archive suffix and settle-change detector, never the identity. */
  hash: string;
  /** Leading frontmatter `urgent: true`; the steer drains its iteration. */
  urgent: boolean;
  /** Leading frontmatter `at: boundary`; held unprocessed until the next consult. */
  at?: "boundary";
  /** Leading frontmatter `epic: <name>`; the epic whose PM and architect own it. */
  epic?: string;
  /** Every epic the goal PM attributed the steer to; the delivered copy keeps the full list. */
  epics?: readonly string[];
}

export interface ScanOptions {
  /** How long a file's size must hold still before it is claimed. */
  settleMs?: number;
}

/**
 * One hold file as the PM wrote it. Its name is the hold's owner: a pending
 * steer on the steer turn, a concern's or debt's id on a concern turn.
 */
export interface Hold {
  steer: string;
  slugs: string[];
  goal: boolean;
  /** Why the PM closed the concern this hold names as stale; absent on every other hold. */
  closed?: string;
  /** Legacy: older stores stamped a raising-seq watermark; parsed and ignored. */
  closedSeq?: number;
  /** Kernel-stamped ISO fill time of a PM close (hold-file mtime at the first sync that saw it), deciding whether a green was recorded after the close; absent on holds the PM wrote. */
  closedAt?: string;
}
/** Options for reading hold files. */
export interface ReadHoldsOptions {
  /** Task slugs the caller knows; a hold naming anything else is a finding. */
  knownSlugs?: ReadonlySet<string> | readonly string[];
}

/** A hold file that decides nothing; `sweepHolds` parks it, a read only reports it. */
export interface HoldFinding {
  /** Goal-relative path of the hold file. */
  file: string;
  kind: "malformed" | "unknown-slug";
  reason: string;
}
