/** `factory since`: what happened in a goal after a record or an instant. */

import type { Cause, Concern, TaskStatus } from "./types.js";

/** One record reference: seq, directory name and dashboard-relative path. */
export interface SinceRecordRef {
  seq: number;
  /** The record directory name (`02750-i8-plancheck-r1`). */
  id: string;
  /** The dashboard-relative path (`records/<id>`). */
  record: string;
  step: string;
  round: number;
  startedAt: string;
  slug?: string;
}

/** A task whose first record sits inside the window. */
export interface SinceTaskTouched {
  slug: string;
  title: string;
  /** The derived current state; `unknown` when no state names the slug. */
  state: TaskStatus | "unknown";
  first: SinceRecordRef;
}

/** One concern raised inside the window, with the record that raised it. */
export interface SinceConcern {
  id?: string;
  kind: Concern["kind"];
  calibration: Concern["calibration"];
  text: string;
  evidence?: string;
  step: string;
  slug?: string;
  /** True when the raising record is a debt step. */
  debtRecord: boolean;
  record: SinceRecordRef;
}

/** One debt step inside the window. */
export interface SinceDebtRecord {
  slug: string;
  /** Non-dismissed concerns the debt record carries. */
  debts: number;
  summary: string;
  record: SinceRecordRef;
}

/** The prior round's signal a rework round answers, with the verdict it read. */
export interface SincePriorSignal extends SinceRecordRef {
  verdict?: string;
  ok?: boolean;
}

/** One r2+ implement round inside the window, with the cause it answers. */
export interface SinceImplementRound {
  slug: string;
  round: number;
  cause: string;
  record: SinceRecordRef;
  prior?: SincePriorSignal;
}

/** One QA turn with findings inside the window. */
export interface SinceQaRelaunch {
  slug: string;
  findings: number;
  firstFinding?: string;
  record: SinceRecordRef;
}

/** A red checks/merge run and the green run that closed it. */
export interface SinceFailedThenGreen {
  slug: string;
  step: string;
  cause?: Cause;
  /** Gate names red on the failed run. */
  failedGates: string[];
  failed: SinceRecordRef;
  green: SinceRecordRef;
}

/** One base advance inside the window, with the merges that moved the head. */
export interface SinceBaseAdvance {
  slug: string;
  /** Ok-merge seqs since the slug's previous record. */
  merges: number[];
  record: SinceRecordRef;
}

/** One terminal step inside the window. */
export interface SinceLanding {
  slug: string;
  step: "merge" | "park" | "finish" | "cancel";
  ok?: boolean;
  cause?: Cause;
  commit?: string;
  record: SinceRecordRef;
}

/** Rework done inside the window, grouped by kind. */
export interface SinceRework {
  implementRounds: SinceImplementRound[];
  qaRelaunches: SinceQaRelaunch[];
  failedThenGreen: SinceFailedThenGreen[];
  baseAdvances: SinceBaseAdvance[];
}

/** Landings inside the window, grouped by terminal step. */
export interface SinceLandings {
  merges: SinceLanding[];
  parks: SinceLanding[];
  finishes: SinceLanding[];
  cancels: SinceLanding[];
}

/** The whole `since` answer for one goal and bound. */
export interface SinceReport {
  goal: string;
  /** The `--since` value as given. */
  since: string;
  boundKind: "seq" | "time";
  /** Min/max seq inside the window and its size; 0/0 when empty. */
  window: { from: number; to: number; count: number };
  tasksTouched: SinceTaskTouched[];
  concerns: SinceConcern[];
  debtRecords: SinceDebtRecord[];
  rework: SinceRework;
  landings: SinceLandings;
}
