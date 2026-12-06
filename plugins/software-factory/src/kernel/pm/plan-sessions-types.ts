/** Plan-bullet baseline and PM session handle shapes. */

import type { SessionRef } from "../../harness/types.js";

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

/** PM session handles per scope, stored under the records root. */
export interface PlanSessions {
  session?: SessionRef;
  sessions?: Record<string, SessionRef>;
}
