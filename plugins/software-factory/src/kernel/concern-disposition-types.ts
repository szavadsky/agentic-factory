/** Concern disposition and derivation shapes. */

import type { StepRecord } from "./types.js";

export type ConcernDispositionKind =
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
  /** Addressed only: the architect turn whose pack showed the concern; a same-evidence re-raise does not reopen a failing gate. */
  architectTurn?: boolean;
}

/** One raise of a concern, as the decider reads its breadth. */
export interface ConcernRaiser {
  slug?: string;
  seq: number;
}

/** A derived concern: every raise of one identity, folded. */
export interface DerivedConcern {
  id: string;
  kind: string;
  calibration: string;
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
  firstCalibration: string;
  firstSource: string;
  firstIteration: number;
  firstIngestId?: string;
}

/** The minimal hold shape a disposition reads: a closed hold dismisses, a bare one passes on. */
export interface ConcernHoldRef {
  steer: string;
  closed?: string;
  closedSeq?: number;
}

export interface ConcernDerivation {
  concerns: Map<string, DerivedConcern>;
  dispositions: Map<string, ConcernDisposition>;
  aliases: ReadonlyMap<string, readonly string[]>;
  reopenedAt: ReadonlyMap<string, number>;
}

export interface DeriveConcernOptions {
  tasks?: readonly import("./types.js").TaskFile[];
  holds?: readonly ConcernHoldRef[];
  /** Audience filter over raising records; dispositions still read every record. */
  includeRaise?: (rec: StepRecord) => boolean;
}

/** One open concern in the undisposed view: no disposition stands. */
export interface UndisposedConcern {
  id: string;
  kind: string;
  calibration: string;
  text: string;
  evidence?: string;
  source: string;
  occurrences: number;
  raisers: ConcernRaiser[];
}

/** One raise fact folded into a concern's derivation state. */
export interface RaiseFact {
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
  /** Evidence keys the addressing disposition covered; a later raise outside it reopens. */
  addressedSnapshot?: Set<string>;
  followUpSlug?: string;
  followUpSeq?: number;
  reopenedSeq?: number;
  holdClosed?: boolean;
}
