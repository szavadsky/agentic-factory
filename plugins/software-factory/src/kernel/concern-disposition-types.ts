/** Concern disposition and derivation shapes. */

import type { StepRecord } from "./types.js";

type ConcernDispositionKind =
  | "task"
  | "follow-up"
  | "plan-checker"
  | "architect"
  | "duplicate"
  | "addressed"
  | "dismissed";

export interface ConcernDisposition {
  id: string;
  kind: ConcernDispositionKind;
  /** Seq of the record that wrote the disposition; for folds, the last raise it covers. */
  seq: number;
  slug?: string;
  of?: string;
  reason?: string;
  /** Addressed only: seq of the addressing fact (resolve, merge, green run, close). */
  factSeq?: number;
  mechanical?: boolean;
}

/** One raise of a concern, as the settler reads its breadth. */
interface ConcernRaiser {
  slug?: string;
  seq: number;
  /** The raising record's step; absent on hand-built raisers. */
  step?: string;
}

/** A derived concern: every raise of one identity, folded. */
export interface DerivedConcern {
  id: string;
  kind: string;
  /** Legacy ingest only: false for an old `fyi` entry that was never open. */
  open?: boolean;
  text: string;
  evidence?: string;
  source: string;
  occurrences: number;
  raisers: ConcernRaiser[];
  evidences: string[];
  firstSeq: number;
  lastSeq: number;
  gate?: string;
  /** First raise, for views that register the first carrier (the debt register). */
  firstText: string;
  firstEvidence?: string;
  firstSource: string;
  firstIteration: number;
  firstIngestId?: string;
  /** The latest decision new evidence reopened. */
  earlier?: ConcernDisposition;
}

/** The minimal hold shape a disposition reads: a closed hold dismisses, a bare one sends it on. */
export interface ConcernHoldRef {
  steer: string;
  closed?: string;
  /** When the hold closed its concern; absent covers every raise. */
  closedAt?: string;
}

export interface ConcernDerivation {
  concerns: Map<string, DerivedConcern>;
  dispositions: Map<string, ConcernDisposition>;
  aliases: ReadonlyMap<string, readonly string[]>;
  reopenedAt: ReadonlyMap<string, number>;
  /** Hold names whose close new evidence overtook: they judge nothing any more. */
  overtakenCloses: ReadonlySet<string>;
}

export interface DeriveConcernOptions {
  tasks?: readonly import("./types.js").TaskFile[];
  holds?: readonly ConcernHoldRef[];
  /** Configured task flows, so review pushback reads step roles instead of names. */
  flows?: Readonly<Record<string, import("./types.js").FlowDefinition>>;
  /** Audience filter over raising records; dispositions still read every record. */
  includeRaise?: (rec: StepRecord) => boolean;
}

/** One open concern in the undisposed view: no disposition stands. */
export interface UndisposedConcern {
  id: string;
  kind: string;
  text: string;
  evidence?: string;
  source: string;
  occurrences: number;
  raisers: ConcernRaiser[];
}

/** One raise fact folded into a concern's derivation state. */
interface RaiseFact {
  seq: number;
  /** Step record that raised the concern. */
  record: StepRecord;
  evidenceKey: string;
}

/** Mutable per-identity derivation state the disposition steps fold records into. */
export interface State {
  derived: DerivedConcern;
  facts: RaiseFact[];
  disposition?: ConcernDisposition;
  /** Evidence keys the standing addressed/dismissed disposition covered; a later raise outside it reopens. */
  coveredEvidence?: Set<string>;
  followUpSlug?: string;
  followUpSeq?: number;
  reopenedSeq?: number;
}
