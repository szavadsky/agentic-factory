/**
 * One turn-end state machine for omp and acpx: yielded ⇒ grace ⇒ close stdin
 * ⇒ term ⇒ kill, reaping the harness process group. Idle/wall kills use the
 * same path, so the yielded-but-alive class (FI-108) and timeout kills share
 * one exit that also reaps orphaned children (FI-104 factory side).
 */
import type { HarnessExitHandle } from "./types.js";

/** Grace after a yield for the harness to exit before stdin is closed. */
export const HARNESS_YIELD_GRACE_MS = 2_000;

/** Grace between stdin close and SIGTERM on the abort path, so the harness observes EOF before the signal. It is carved out of the yield grace, keeping the abort exit within yield + term + kill. */
export const HARNESS_STDIN_SETTLE_MS = 250;

/** Grace after SIGTERM before SIGKILL on the harness process group. */
export const HARNESS_TERM_GRACE_MS = 1_000;

/** Final wait after SIGKILL before the exit path gives up waiting. */
export const HARNESS_KILL_GRACE_MS = 500;

/** Grace after a harness turn returned while its group is still live. */
export const HARNESS_LIVE_SETTLE_GRACE_MS = 2_000;

/**
 * The shared exit path: close stdin, wait the grace, SIGTERM, wait, SIGKILL.
 * Resolves once the leader exits or the kill grace ends; the caller's seam
 * reap runs on the exit path.
 */
export async function closeHarnessChild(
  handle: HarnessExitHandle,
  graceMs: number = HARNESS_YIELD_GRACE_MS,
  termGraceMs: number = HARNESS_TERM_GRACE_MS,
  killGraceMs: number = HARNESS_KILL_GRACE_MS,
): Promise<void> {
  try {
    handle.closeStdin();
  } catch {
    // Stdin already gone; the exit path carries the result.
  }
  const closed = await Promise.race([
    handle.exited.then(() => true),
    new Promise<boolean>((resolve) =>
      setTimeout(() => resolve(false), graceMs),
    ),
  ]);
  if (closed) return;
  handle.kill("SIGTERM");
  const graceful = await Promise.race([
    handle.exited.then(() => true),
    new Promise<boolean>((resolve) =>
      setTimeout(() => resolve(false), termGraceMs),
    ),
  ]);
  if (!graceful) {
    handle.kill("SIGKILL");
    await Promise.race([
      handle.exited,
      new Promise<void>((resolve) => setTimeout(resolve, killGraceMs)),
    ]);
  }
}
