/** Plan-bullet baseline and PM session handle shapes. */

import type { SessionRef } from "../../harness/types.js";
import type { TaskStatus } from "../types.js";

/** Per plan, the bullet block and milestone section text each slug was derived from, the plan text, and stored revisions. */
export interface BulletBaseline {
  plans: Record<string, Record<string, string>>;
  texts?: Record<string, string>;
  /** Per plan, the milestone section text each slug was derived from. */
  milestones?: Record<string, Record<string, string>>;
  /** The task-file revision each slug was derived at, so a later changed bullet or milestone text without a bump is visible. */
  revisions?: Record<string, number>;
}

/** An older kernel's layout: sessions baselined alongside the plans, read once at migration. */
export interface StoredBaseline extends BulletBaseline {
  /** The goal PM's session, kept for baselines written before per-scope sessions. */
  session?: SessionRef;
  /** One compacted session per PM scope: the epic name, empty for the goal. */
  sessions?: Record<string, SessionRef>;
}

/** One open task in a PM task baseline snapshot. The contentHash excludes deps, so deps/material changes classify separately. */
export interface PmTaskBaselineRow {
  status: TaskStatus | "new";
  deps: string[];
  contentHash: string;
}

/** The open-task view an accepted derive turn's session last saw, keyed by task. */
export type PmTaskBaseline = Record<string, PmTaskBaselineRow>;

/** PM session handles per scope, stored under the records root. */
export interface PlanSessions {
  session?: SessionRef;
  sessions?: Record<string, SessionRef>;
  /** Per-scope snapshots paired with that scope's session in the same file. */
  taskBaselines?: Record<string, PmTaskBaseline>;
}
