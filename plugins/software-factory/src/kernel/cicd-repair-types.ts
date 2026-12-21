/** The reserved task type of the kernel-authored CI/CD repair task. */
export const CICD_REPAIR_TYPE = "cicd-repair";

/** The kernel step that files a failed CI/CD repair into the concerns funnel as an urgent concern; never an architect consult. */
export const CICD_ESCALATION_STEP = "cicd-escalation";

/** Skip owner for entries whose repair closed unmerged: they stay in force, listed to the funnel and the next architect pack; a later repair may re-own them. The colon keeps it from ever being a valid task slug, so no task can shadow or settle these entries. */
export const CICD_ARCHITECT_OWNER = "plan:cicd-architect";

/** One disabled-test entry: the tests, why, and the repair task that owns re-enabling them. */
export interface CicdSkipEntry {
  tests: string[];
  cause: string;
  concernSeq: number;
  repairSlug: string;
}

/** Evidence a CI/CD repair task body carries beyond its cause and tests. */
export interface CicdRepairEvidence {
  /** The raising concern's evidence, verbatim. */
  concern?: string;
  /** The dev-pipeline verdict summary. */
  pipeline?: string;
  /** Absolute path of the dev-pipeline record directory. */
  pipelineRecord?: string;
  /** Absolute path of the dev-pipeline log file, when one exists. */
  pipelineLog?: string;
  /** Confirmed gate adjudications, one rendered line each. */
  adjudications?: readonly string[];
  /** Absolute path of the record that confirmed the adjudications. */
  adjudicationRecord?: string;
}
