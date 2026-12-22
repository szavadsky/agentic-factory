/** The drain controller's contract for SIGINT/SIGTERM/SIGHUP. */

export type DrainSignal = "SIGINT" | "SIGTERM" | "SIGHUP";

export type Terminator = (graceMs?: number) => Promise<void>;

export interface DrainController {
  /** First signal: stop dispatching, let in-flight turns finish. */
  readonly draining: boolean;
  /** Second signal: kill child process groups; interrupted task turns stay in flight for the relaunch. */
  readonly aborted: boolean;
  readonly interruptedBy?: DrainSignal;
  /** Aborted on the second signal to cancel in-flight slots and calls. */
  readonly signal: AbortSignal;
  shouldStop(): boolean;
  /** Signal entrypoint, public so the drain contract is testable without OS signals. */
  handleSignal(signal: DrainSignal): void;
  install(): () => void;
}
