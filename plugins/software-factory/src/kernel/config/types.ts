/** Shapes the config loader takes from its callers. */

export interface LoadConfigOptions {
  /** Overrides run-config launch limit (--iterations). */
  iterations?: number;
  /** Overrides run-config checker round limit (--plan-check-rounds). */
  planCheckRounds?: number;
  /** Overrides run-config launch wall limit (--wall-minutes). */
  wallMinutes?: number;
  /** Overrides run-config launch USD limit (--usd). */
  usd?: number;
  /** Overrides run-config launch subscription-use limit (--subscription-use). */
  subscriptionUse?: number;
  /** Overrides run-config infra mode (--on-infra). */
  onInfra?: "stop" | "wait-and-retry";
  /** Explicit run-config path; defaults to <repo>/.factory/run.yaml. */
  runConfigPath?: string;
  /** Process default file; defaults to the package's config/process.yaml. */
  processDefaultPath?: string;
  /** Lenient load: strip unknown keys instead of failing (read-only tools). */
  lenient?: boolean;
}

/** One harness entry's profile, with the file its findings blame. */
export interface HarnessProfile {
  harness: string;
  file: string;
  data: unknown;
}
