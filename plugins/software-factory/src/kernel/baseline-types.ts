/** The base-gate shapes pre-flight records and every task's gate verdict reads. */

import type { CheckResult } from "../core/checks/types.js";

export interface BaselineResult {
  commit: string;
  ok: boolean;
  checks: CheckResult[];
  /** False when an identical base commit was already checked (reported once). */
  fresh: boolean;
  /** The baseline could not run; it is journaled as infra, never red, and retried next launch. */
  infra?: boolean;
  /** The repository the run checked; absent for a one-repo project. */
  repo?: string;
}

/** One repository's last recorded base-gate run. */
export interface RepoBaseGateState {
  repo: string;
  commit: string;
  ok: boolean;
  checks: CheckResult[];
  /** The picked record's directory name, pointing to its full gate output; absent on hand-built states. */
  record?: string;
}

/** The last recorded base-gate run; absent before pre-flight has checked a base. */
export interface BaseGateState {
  commit: string;
  ok: boolean;
  checks: CheckResult[];
  /** The primary repo record's directory name; absent on hand-built states. */
  record?: string;
  /** One entry per checked repo, manifest repo first; absent for one-repo projects and pre-repo-set records. */
  repos?: readonly RepoBaseGateState[];
}
