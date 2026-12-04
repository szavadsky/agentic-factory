/** The reserved task type of the kernel-authored CI/CD repair task. */
export const CICD_REPAIR_TYPE = "cicd-repair";

/** One disabled-test entry: the tests, why, and the repair task that owns re-enabling them. */
export interface CicdSkipEntry {
  tests: string[];
  cause: string;
  concernSeq: number;
  repairSlug: string;
}
