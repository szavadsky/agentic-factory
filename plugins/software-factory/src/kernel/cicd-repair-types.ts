import type { CicdConcernKind } from "./types/outcome.js";
import type { ProcessConfig, TaskFile } from "./types.js";

/** The reserved task type of the kernel-authored CI/CD repair task. */
export const CICD_REPAIR_TYPE = "cicd-repair";

/** The kind and flow the process config gives the repair task type. */
export function repairTaskShape(
  process: ProcessConfig,
): Pick<TaskFile, "kind" | "flow"> {
  const type = process.taskTypes[CICD_REPAIR_TYPE];
  if (!type) {
    throw new Error(`task type "${CICD_REPAIR_TYPE}" is not configured`);
  }
  return { kind: type.kind ?? "development", flow: type.flow };
}

/** The workspace-relative file holding the kernel's CI/CD repair failure index. */
export const CICD_REPAIR_INDEX_FILE = "cicd-repair-index.json";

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
  repo?: string;
  /**
   * Persists skips requested after the owning repair already merged:
   * the repair is closed and can no longer own or clear them, so the
   * entry survives until the merged repair is in every live task tree
   * and retirement clears them.
   */
  requestedAfterMerge?: true;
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

/** One failure a repair owns: a test on a gate, a ledger fingerprint, or both. */
export interface CicdRepairFailure {
  gate: string;
  test?: string;
  fingerprint?: string;
  repo?: string;
}

/** What the one repair constructor needs to own or extend a repair. */
export interface OpenCicdRepairRequest {
  concernSeq: number;
  repo?: string;
  kind: CicdConcernKind;
  cause: string;
  /** Tests named in the repair brief; defaults to `skipTests`. */
  tests?: readonly string[];
  /** Tests disabled in the goal skip list, owned by this repair. */
  skipTests?: readonly string[];
  source?: string;
  evidence?: CicdRepairEvidence;
  /** Failures this repair owns; derived from tests or cause when absent. */
  failures?: readonly CicdRepairFailure[];
}

/** One repair's failure keys and the origin sources its brief already carries. */
export interface CicdRepairIndexEntry {
  repairSlug: string;
  keys: string[];
  sources: string[];
}

/** Durable goal-side mapping from failure keys to repair tasks. */
export interface CicdRepairIndex {
  version: 1;
  repairs: CicdRepairIndexEntry[];
}
