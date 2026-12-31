/**
 * The launch's public shape: the options a caller passes, the factory that
 * builds harnesses for it, and the result it stops with. The launch modules
 * share these types; `launch.ts` re-exports them as the public face.
 */
import type { Os } from "../core/os/types.js";
import type { CacheTtl, Harness } from "../harness/types.js";
import type { PriceSource } from "./openrouter.js";
import type { DrainController, DrainSignal } from "./signals.js";
import type { DashboardConfig } from "./types/config.js";
import type { HarnessConfig, State } from "./types.js";

/** A launch refused before its first turn: configuration, intent or run lock. */
export class LaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LaunchError";
  }
}

export interface HarnessFactoryContext {
  /** Per-launch store: `<sessions.dir>/<goal>/<launch-id>/`. */
  sessionDir: string;
  /** Run-config harness entries; each acpx entry binds one harness id. */
  harnesses?: Record<string, HarnessConfig>;
  /** Provider cache window from `sessions.retention`; every adapter stamps it. */
  retention: CacheTtl;
  /** Artifact LSP enabled by the run config: the harness-agnostic config a harness's `config` block translates and installs. */
  lsp?: { config: string };
}

export type HarnessFactory = (
  context: HarnessFactoryContext,
) => Record<string, Harness> | Promise<Record<string, Harness>>;

export interface LaunchDashboardOptions {
  goal: string;
  goalDir: string;
  recordsDir: string;
  sessionsDir?: string;
  config?: Partial<DashboardConfig>;
}

export interface LaunchDashboardHandle {
  stop: () => Promise<void>;
}

export type LaunchDashboardStarter = (
  opts: LaunchDashboardOptions,
) => Promise<LaunchDashboardHandle | undefined>;

export interface RunGoalOptions {
  repo: string;
  goal: string;
  iterations?: number;
  planCheckRounds?: number;
  wallMinutes?: number;
  usd?: number;
  subscriptionUse?: number;
  onInfra?: "stop" | "wait-and-retry";
  stopFile?: string;
  runConfigPath?: string;
  /** Inject ready harnesses (fake harness in tests); skips the factory. */
  harnesses?: Record<string, Harness>;
  /** Test seam for the global acpx sessions store; defaults to ~/.acpx/sessions. */
  acpxSessionsDir?: string;
  harnessFactory?: HarnessFactory;
  binaries?: Record<string, string | undefined>;
  signals?: DrainController;
  baseGates?: boolean;
  /** The build this process executes from; absent reads the running package when it is a pin. */
  pinBuild?: string;
  /** Price cache and fetcher; undefined means the shared cache plus network. */
  priceSource?: PriceSource;
  /** Test seam for wait-and-retry infra sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** Test seam for the platform driver; defaults to the host's. */
  os?: Os;
  /** Niceness the launch lowers itself to, inherited by every child; defaults to 10. */
  niceness?: number;
  /** Launch-bound clock; defaults to Date.now. */
  now?: () => number;
  /** Optional launcher for the sidecar dashboard; omitted runs without a dashboard. */
  startDashboard?: LaunchDashboardStarter;
  /** Test seam for the run-log heartbeat cadence; defaults to RUN_LOG_HEARTBEAT_MS. */
  runLogHeartbeatMs?: number;
}

export type InfraWaitStop =
  "retry" | "stop-file" | "interrupted" | "wall" | "limit";

export type LaunchStop =
  | "done"
  | "blocked"
  | "iteration-limit"
  | "launch-bound"
  | "stop-file"
  | "promote"
  | "interrupted"
  | "infra";

export interface LaunchResult {
  goal: string;
  iterations: number;
  /** Parallel epic consults started this launch, beside the top-level iterations count. */
  epicConsults: number;
  state: State;
  lastSummary?: string;
  stop: LaunchStop;
  /** Why the launch stopped: the pre-iteration failure, or the infrastructure stop that ended it. */
  cause?: string;
  interruptedBy?: DrainSignal;
  recoveredRecords: number;
}
