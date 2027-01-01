/** What launch setup hands the goal loop after its one-shot work. */

import type { DrainController } from "./signals.js";
import type { KernelRuntime, LaunchTarget, SlowFastMode } from "./types.js";

export interface LaunchSetup {
  target: LaunchTarget;
  repoRoot: string;
  configs: KernelRuntime["configs"];
  paths: KernelRuntime["paths"];
  repoPaths: KernelRuntime["repoPaths"];
  /** Preflight warnings raised before launch setup, recorded once the store opens. */
  warnings?: string[];
}

export interface PreparedLaunch {
  setup: LaunchSetup;
  store: KernelRuntime["store"];
  runtime: KernelRuntime;
  signals: DrainController;
  /** This launch's resolved slow/fast mode; `off` starts no tester. */
  slowFastMode: SlowFastMode;
  /**
   * Finishes this launch: writes the terminal log line, then tears down the
   * log tee, the heartbeat, the scratch dir, the run lock and the handlers.
   * Awaits the background base check(s) before teardown so no gate process
   * outlives the launch (lock release included). Idempotent.
   */
  finish: () => Promise<void>;
}
