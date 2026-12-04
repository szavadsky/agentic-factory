/** The reserved task type of the kernel-authored CI/CD repair task. */
export const CICD_REPAIR_TYPE = "cicd-repair";

/** Skip owner marking entries a failed-repair architect consult took over; a later repair may re-own them. The colon keeps it from ever being a valid task slug, so no task can shadow or settle plan-owned entries. */
export const CICD_ARCHITECT_OWNER = "plan:cicd-architect";

/** One disabled-test entry: the tests, why, and the repair task that owns re-enabling them. */
export interface CicdSkipEntry {
  tests: string[];
  cause: string;
  concernSeq: number;
  repairSlug: string;
}
