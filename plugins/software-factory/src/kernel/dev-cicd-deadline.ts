/**
 * The bounds one focused CI/CD confirmation runs under: the declared tests
 * gate's timeout as a single deadline shared by every attempt and target,
 * plus the suite bound the too-slow kind is judged against.
 */
import type { HostPlatform } from "../core/os/types.js";
import { gateTimeoutSec } from "./gate-command.js";
import type {
  ConfirmationDeadline,
  DevPipelineError,
} from "./dev-cicd-types.js";
import { SUITE_BUDGET_MS } from "./test-runtimes-types.js";
import type { GateConfig } from "./types.js";
import type { CicdConcernKind } from "./types/outcome.js";

/** Suite wall budget in milliseconds: the declared tests gate's bound (its platform override when given) capped at SUITE_BUDGET_MS. */
export function suiteBoundMs(
  gate: GateConfig | undefined,
  platform?: HostPlatform,
): number {
  if (!gate) return SUITE_BUDGET_MS;
  return Math.min(SUITE_BUDGET_MS, gateTimeoutSec(gate, platform) * 1000);
}

/** Starts the shared confirmation deadline for one focused confirmation. */
export function confirmationDeadline(
  timeoutSec: number,
  boundMs: number,
): ConfirmationDeadline {
  const startedAtMs = Date.now();
  return {
    startedAtMs,
    timeoutSec,
    boundMs,
    expiresAtMs: startedAtMs + timeoutSec * 1000,
    waitedMs: 0,
  };
}

/** Recorded wait time that does not count against the confirmation deadline. */
function deadlineWaitedMs(deadline: ConfirmationDeadline): number {
  return deadline.waitedMs ?? 0;
}

/** Remaining active confirmation deadline time in milliseconds. */
export function deadlineRemainingMs(
  deadline: ConfirmationDeadline,
  now = Date.now(),
): number {
  return Math.max(0, deadline.expiresAtMs - now + deadlineWaitedMs(deadline));
}

/** Whether the shared confirmation deadline has expired. */
export function deadlineExpired(
  deadline: ConfirmationDeadline,
  now = Date.now(),
): boolean {
  return deadlineRemainingMs(deadline, now) <= 0;
}

/** The advisory error returned when the shared confirmation deadline expires. */
export function deadlineExpiredError(
  kind: CicdConcernKind,
  deadline: ConfirmationDeadline,
  cause: string,
): DevPipelineError {
  const elapsedMs = Math.max(
    0,
    Date.now() - deadline.startedAtMs - deadlineWaitedMs(deadline),
  );
  return {
    error: `${kind} concern confirmation deadline expired: ${cause} after ${elapsedMs}ms exceeded the ${deadline.timeoutSec}s deadline`,
    couldNotStart: true,
  };
}
