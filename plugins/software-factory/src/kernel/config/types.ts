/** Shapes the config loader takes from its callers. */

import type { SemaphoreDeclaration } from "../../core/semaphores-types.js";
import type { Finding } from "../findings.js";
import type { AliasConfig, ConfigFiles, GateConfig } from "../types.js";

export interface LoadConfigOptions {
  /** Overrides run-config launch limit (--iterations). */
  iterations?: number;
  /** Overrides run-config plan-check round limit (--plan-check-rounds). */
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

/** Alias fields lease tools read. */
export type LeaseAliasConfig = Pick<AliasConfig, "subscription" | "fallbacks">;

/** The config slices lease tools read: repo gates and each layer's semaphores. */
export interface LeaseConfig {
  repo?: {
    gates?: readonly Pick<
      GateConfig,
      "id" | "semaphores" | "minimum" | "waitSec"
    >[];
    semaphores?: readonly SemaphoreDeclaration[];
  };
  process?: { semaphores?: readonly SemaphoreDeclaration[] };
  run?: {
    semaphores?: readonly SemaphoreDeclaration[];
    aliases?: Record<string, LeaseAliasConfig>;
    limits?: { scriptSemaphore?: string };
  };
  files?: ConfigFiles;
  /** Layers whose YAML could not be read; their declarations are unknown. */
  unavailableLayers?: readonly Finding[];
}
