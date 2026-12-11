/** What launch setup hands the goal loop after its one-shot work. */

import { type RunLockHandle } from "../cli/lock.js";
import { type DrainController } from "./signals.js";
import type { KernelRuntime, LaunchTarget, SlowFastMode } from "./types.js";

export interface LaunchSetup {
  target: LaunchTarget;
  repoRoot: string;
  configs: KernelRuntime["configs"];
  paths: KernelRuntime["paths"];
  repoPaths: KernelRuntime["repoPaths"];
}

export interface PreparedLaunch {
  setup: LaunchSetup;
  /** This launch's kernel scratch root, removed at launch end. */
  scratchDir: string;
  store: KernelRuntime["store"];
  runtime: KernelRuntime;
  signals: DrainController;
  uninstall: (() => void) | undefined;
  lock: RunLockHandle;
  /** This launch's resolved slow/fast mode; `off` starts no tester. */
  slowFastMode: SlowFastMode;
  /** Stops this launch's run log: the console copy and the heartbeat. */
  closeRunLog: () => void;
}
