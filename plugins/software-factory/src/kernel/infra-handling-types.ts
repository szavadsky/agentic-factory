/** Types shared by infra-handling and its execution module. */
import type { CheckResult } from "../core/checks/types.js";
import type { TurnTarget } from "./flow-types.js";
import type {
  InfraAdjudicationResult,
  InfraHandling,
  InfraIncident,
  InfraIncidentSource,
} from "./infra-types.js";
import type { KernelRuntime } from "./types.js";

export interface ApplyOptions {
  runtime: KernelRuntime;
  iteration: number;
  leasePriority?: number;
  source: InfraIncidentSource;
  slug?: string;
  worktree: string;
  checks: CheckResult[];
  red: readonly CheckResult[];
  incident: InfraIncident;
  preexisting: ReadonlySet<string>;
}

export interface HandlingResult {
  checks: CheckResult[];
  infra?: InfraAdjudicationResult["infra"];
}

export interface Decision {
  handling: InfraHandling;
  reason?: string;
  /** The fix step's target when `fallback` can move it. */
  target?: TurnTarget;
}
