import { logger } from "../core/logger.js";
import { terminateAllChildGroups } from "../core/shutdown.js";
import type {
  DrainSignal,
  Terminator,
  DrainController,
} from "./signals-types.js";
export type { DrainController, DrainSignal } from "./signals-types.js";

/** Standard shell exit codes for the termination signals this controller drains. */
const EXIT_CODE: Record<DrainSignal, number> = {
  SIGINT: 130,
  SIGTERM: 143,
  SIGHUP: 129,
};

/**
 * SIGINT/SIGTERM/SIGHUP policy: first drains, second aborts in-flight turns
 * (their partial trees commit cancelled; the relaunch dispatches the step
 * again), third force-exits. SIGHUP covers console close, so it records its
 * interruption and drains like the other termination signals.
 */
export function createDrainController(
  terminate: Terminator = terminateAllChildGroups,
): DrainController {
  let draining = false;
  let aborted = false;
  let interruptedBy: DrainSignal | undefined;
  let count = 0;
  let uninstall: (() => void) | undefined;
  const abort = new AbortController();

  const handleSignal = (signal: DrainSignal): void => {
    count += 1;
    interruptedBy ??= signal;
    if (count === 1) {
      draining = true;
      logger.warn(
        "[factory] signal received: draining (no new dispatch; signal again to abort in-flight turns)",
      );
      return;
    }
    if (count === 2) {
      draining = true;
      aborted = true;
      logger.warn(
        "[factory] second signal: aborting in-flight turns; their partial work commits and the step relaunches",
      );
      abort.abort();
      void terminate(500);
      return;
    }
    logger.warn("[factory] third signal: forcing exit");
    process.exit(EXIT_CODE[signal]);
  };

  const controller: DrainController = {
    get draining() {
      return draining;
    },
    get aborted() {
      return aborted;
    },
    get interruptedBy() {
      return interruptedBy;
    },
    get signal() {
      return abort.signal;
    },
    shouldStop() {
      return draining;
    },
    handleSignal,
    install() {
      if (uninstall) return uninstall;
      const onInt = () => handleSignal("SIGINT");
      const onTerm = () => handleSignal("SIGTERM");
      const onHup = () => handleSignal("SIGHUP");
      process.on("SIGINT", onInt);
      process.on("SIGTERM", onTerm);
      process.on("SIGHUP", onHup);
      uninstall = () => {
        process.removeListener("SIGINT", onInt);
        process.removeListener("SIGTERM", onTerm);
        process.removeListener("SIGHUP", onHup);
        uninstall = undefined;
      };
      return uninstall;
    },
  };
  return controller;
}
