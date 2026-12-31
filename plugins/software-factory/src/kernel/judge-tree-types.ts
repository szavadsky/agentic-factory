/** The public shapes of the one gate runner callers judge through. */
import type { CheckResult } from "../core/checks/types.js";
import type { HostPlatform } from "../core/os/types.js";
import type { GateEnv } from "./gates-types.js";
import type { GateConfig, StepRecord } from "./types.js";

type JudgeState = "green" | "red" | "pending" | "infra";

/** One gate's verdict on a tree, with the check and log evidence behind it. */
export interface Judged {
  /** Every repo of the goal, `:`-joined. */
  tree: string;
  /** The gate whose verdict this is. */
  gate: string;
  /** Command, env, format and tier of the gate. */
  definition: string;
  state: JudgeState;
  checks: CheckResult[];
  /** A remote run to follow; absent for a local run. */
  runId?: string;
  /** The record a reused verdict came from. */
  reusedFrom?: StepRecord;
}

/** What one caller asks the runner to judge. */
export interface JudgeRequest {
  /** Configs, paths, records and drain signal of the launch. */
  env: GateEnv;
  /** Where the gates run. */
  cwd: string;
  /** The judged tree tuple; absent runs fresh without sharing. */
  tree?: string;
  /** Resolved gates; absent resolves the launch's declared gates. */
  gates?: readonly GateConfig[];
  /** Restrict to these gate ids. */
  only?: ReadonlySet<string>;
  /** The task the gates run for: its own CI/CD skip entries stay off. */
  owner?: string;
  /** The platform the gates run under; absent reads the host's. */
  platform?: HostPlatform;
  /** Priority for acquiring gate leases; absent uses the default. */
  leasePriority?: number;
  signal?: AbortSignal;
  /**
   * How recorded evidence is shared: `"any"` reuses a complete run (green or
   * red), `"green"` only a run this caller accepts as green under
   * `preexisting`, `"none"` runs every gate fresh. Default `"any"`.
   */
  reuse?: "any" | "green" | "none";
  /** The caller's red acceptance policy, used by `reuse: "green"`. */
  preexisting?: ReadonlySet<string>;
  /** Records searched for reuse; absent reads the store's. */
  records?: readonly StepRecord[];
  /** Maps one fresh gate run's check before it is judged (baseline wording). */
  mapCheck?: (gate: GateConfig, check: CheckResult) => CheckResult;
  /** Set false to run without the CI/CD skip list (baseline). */
  skips?: boolean;
}
