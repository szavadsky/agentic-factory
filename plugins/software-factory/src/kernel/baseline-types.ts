/** The base-gate shapes pre-flight records and every task's gate verdict reads. */

import type { CheckResult } from "../core/checks/types.js";
import type {
  ArtifactStore,
  ConfigBundle,
  GoalPaths,
  StepRecord,
} from "./types.js";

export interface BaselineResult {
  commit: string;
  ok: boolean;
  checks: CheckResult[];
  /** False when an identical base commit was already checked (reported once). */
  fresh: boolean;
  /** The baseline could not run; it is journaled as infra, never red, and re-checked in-run. */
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

/** A configured gate the base record did not run. */
export interface UnrunGate {
  name: string;
  /** The tester's last verdict on the gate; absent when it has given none. */
  tester?: {
    /** Absent on tester records written before they named their commit. */
    commit?: string;
    ok: boolean;
    failing: string[];
  };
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
  /** Configured gates the record did not run; absent when it covers every one. */
  unrun?: readonly UnrunGate[];
}

/** Runs one repo's base check; the caller supplies the tracked `checkBase` or a test fake. */
export type BaselineRecheckRunCheck = (
  configs: ConfigBundle,
  store: ArtifactStore,
  repoRoot: string,
  baseBranch: string,
  commit: string,
  repo?: string,
  goalCheckout?: string,
) => Promise<BaselineResult>;

/** One repo's in-run recheck of an infra baseline at its pinned commit. */
export interface BaselineRecheckRequest {
  configs: ConfigBundle;
  store: ArtifactStore;
  repoRoot: string;
  baseBranch: string;
  commit: string;
  repo?: string;
  goalCheckout?: string;
  /** An already-loaded record snapshot to judge against instead of listing records again. */
  records?: readonly StepRecord[];
  now?: () => number;
  runCheck: BaselineRecheckRunCheck;
}

/** The inputs to an in-run recheck scan across every repo. */
export interface BaselineRecheckScan {
  configs: ConfigBundle;
  store: ArtifactStore;
  repoPaths: readonly GoalPaths[];
  /** An already-loaded record snapshot to judge against instead of listing records again. */
  records?: readonly StepRecord[];
  now?: () => number;
  runCheck: BaselineRecheckRunCheck;
}
