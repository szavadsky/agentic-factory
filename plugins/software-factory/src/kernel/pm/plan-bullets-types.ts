/** Internal shapes shared between plan-bullet edit detection and baseline storage. */
import type { TaskStatus } from "../types.js";

/** One plan's current text. Only plans a derive turn reads are baselined. */
export interface PlanText {
  /** Goal-relative path: `plan.md` or `epics/<epic>.md`. */
  rel: string;
  text: string;
}

/** A task file that exists; a terminal `status` makes its bullet history. */
export interface OpenTask {
  slug: string;
  status?: TaskStatus;
  revision: number;
  milestone?: string;
  epic?: string;
  /** An agent turn ran on this slug; a ready task can carry prior turns. */
  started?: boolean;
  /** A base continuation landed this parked slug's kept work. */
  supersededBy?: string;
  /** The parked slug this task continues. */
  base?: string;
  /** The task file's dependency slugs. */
  deps?: readonly string[];
}

/** An open task's bullet no longer matches the text from which its file was derived. */
export interface BulletEdit {
  slug: string;
  /** The plan that carries the bullet now; the baseline plan when it is gone. */
  plan: string;
  /** The plan the derived bullet lived in. */
  baselinePlan: string;
  /** The derived bullet block, kept until the architect acts. */
  before: string;
  missing: boolean;
  /** The current bullet's line, when it is still in a plan. */
  line?: number;
  /** Which text changed: the task's bullet block, or its milestone section. */
  origin: "bullet" | "milestone";
  /** The milestone whose section text changed; absent on a bullet edit. */
  milestone?: string;
  /** Whether the task has not started (status alone does not say: a ready task can carry prior turns); a started task is amended, not re-derived. */
  unstarted: boolean;
}

export type MilestoneSectionMap = ReadonlyMap<
  string,
  { text: string; line: number }
>;
