/** One intent-agent turn's pre-turn state, settled against its edit. */
export interface IntentTurn {
  /** The kernel iteration the turn runs in. */
  iteration: number;
  /** The steer id; absent on a triage turn, which is neither a task nor a steer. */
  slug?: string;
  /** The goal's pointer note; never edited when it names a repo source. */
  notePath: string;
  noteBefore: string;
  /** The file the turn edits: the note itself, or the repo file it names. */
  file: string;
  /** Repo-relative name of `file` in the diff header. */
  rel: string;
  before: string;
  /** The edited file's checkout-relative path; absent when it is the note. */
  repoRel?: string;
  /** Intent files linked from the central file, with their pre-turn text. */
  linkedFiles: readonly { abs: string; rel: string; before: string }[];
  /** Checkout paths already dirty before the turn; never blamed on it. */
  dirtyBefore: readonly string[];
  /** What the commit message names: the steer id, or the front's triage. */
  label: string;
  /** An annotation turn: triage found the intent has unannotated sections. */
  annotate?: boolean;
}
