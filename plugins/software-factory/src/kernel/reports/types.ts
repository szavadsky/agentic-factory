/**
 * Dated reports a launch writes beside its turns: the mechanical report on a
 * schedule and sooner on trouble, and the report agent's when configured.
 */

import type { StatusStop } from "../status-triage-types.js";
import type { StatusDocument } from "../status-types.js";
import type { State, StepRecord } from "../types.js";

/** Goal-relative folder of the reports, one file each, named by their time. */
export const REPORTS_DIR = "reports";

/** What kind of report a file is: the mechanical one, or the report agent's. */
export type ReportKind = "mechanical" | "agent";

/** The kernel step of the report agent's turns. */
export const REPORT_STEP = "report";

/** The launch's handle on its report timers. */
export interface PeriodicReports {
  /** Launch end: stops the timers and writes the mechanical report still owed. */
  close(stop: StatusStop): Promise<void>;
  /** Stops the timers and a running report agent without writing; safe after `close`. */
  stop(): Promise<void>;
}

/** What one mechanical report is rendered from. */
export interface ReportInput {
  status: StatusDocument;
  state: State;
  /** Records that ended inside the window, after `since` and up to `until`. */
  window: readonly StepRecord[];
  /** Slugs with a turn running now. */
  running: readonly string[];
  since: number;
  until: number;
  /** Why this report was written. */
  trigger: "schedule" | "trouble" | "launch end";
  troubles: readonly string[];
  /** Priced spend of the window's records. */
  spendUsd: number;
}

/** One report file name parsed from the reports folder. */
export interface ReportFileRef {
  /** File name under the reports folder. */
  name: string;
  /** Goal-relative path of the report file. */
  rel: string;
  /** The time the file name states, in epoch milliseconds. */
  at: number;
  kind: ReportKind;
}

/** One saved report on its way out; the body is what is on disk. */
export interface ReportForDelivery {
  kind: ReportKind;
  name: string;
  rel: string;
  file: string;
  /** The time the report's file name states, in ISO form. */
  at: string;
  /** The report as saved on disk. */
  body: string;
}

export interface ReportDeliveryOptions {
  /** Environment the `${NAME}` references read; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Working directory of the push command; defaults to the report file's folder. */
  cwd?: string;
}
