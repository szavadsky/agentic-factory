/**
 * One turn-end state machine for a harness child: yielded ⇒ grace ⇒ close stdin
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

/**
 * Longest a turn's end asks the harness to cancel before the kill, on a host
 * with no signal that does it (Windows). The kernel's settle grace includes it.
 */
export const HARNESS_CANCEL_GRACE_MS = 5_000;

/** Grace after a harness turn returned while its group is still live. */
export const HARNESS_LIVE_SETTLE_GRACE_MS = 2_000;

/** Poll step that notices a leader exit whose stdio never closes. */
const EXIT_POLL_MS = 20;

/**
 * Waits up to `waitMs` for the leader to exit, whether its stdio closes or a
 * descendant keeps the pipes open. A leader whose exit is observed is never
 * signalled by the caller, even if `close` never arrives.
 */
async function waitedExit(
  handle: HarnessExitHandle,
  waitMs: number,
): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (handle.hasExited()) return true;
    const left = deadline - Date.now();
    if (left <= 0) return false;
    const settled = await Promise.race([
      handle.exited.then(() => true),
      new Promise<boolean>((resolve) =>
        setTimeout(() => resolve(false), Math.min(left, EXIT_POLL_MS)),
      ),
    ]);
    if (settled) return true;
  }
}

/**
 * The shared exit path: close stdin, wait the grace, SIGTERM, wait, SIGKILL.
 * Resolves once the leader exits or the kill grace ends; the caller's seam
 * reap runs on the exit path. A leader whose exit is already observed is
 * never signalled, even while a descendant still holds its stdio open.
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
  if (await waitedExit(handle, graceMs)) return;
  handle.kill("SIGTERM");
  if (await waitedExit(handle, termGraceMs)) return;
  handle.kill("SIGKILL");
  await Promise.race([
    handle.exited,
    new Promise<void>((resolve) => setTimeout(resolve, killGraceMs)),
  ]);
}
