/** Downstream launcher/adapter startup failures: a missing prerequisite, not transient auth. */
const STARTUP_FAILURE =
  /ENOENT|command not found|not found on PATH|not recognized as an internal or external command|failed to (?:launch|spawn|start)|cannot (?:launch|spawn|start)|exited before initialize|before initialize completed|startup (?:failed|timed out)|timed out before (?:initialize|session\/new) completed/i;

/** True when probe text names a launcher or adapter that could not start. */
export function isStartupFailure(text: string): boolean {
  return STARTUP_FAILURE.test(text);
}
