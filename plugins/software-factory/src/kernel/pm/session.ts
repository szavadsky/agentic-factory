/** Session reuse and fresh-start policy for PM derive turns. */
import type { SessionRef } from "../../harness/types.js";
import { lastSessionRecord } from "../agent-session.js";
import type { TurnTarget } from "../flow-context.js";
import { canReuseNextIteration, freshSession } from "../session-policy.js";
import type { SessionLaunch } from "../session-types.js";
import { resolveResumableRef } from "../sessions.js";
import type { ArchitectReason, KernelRuntime } from "../types.js";
import { GOAL_PM_SCOPE, scopeEpic } from "./scope.js";
import type { PmScope, PmTurnSetup } from "./types.js";

interface PmDeriveOpts {
  iteration: number;
  scope?: PmScope;
  reason?: ArchitectReason;
}

/** The launch facts a PM derive turn's session policy reads. */
function pmDeriveLaunch(opts: PmDeriveOpts): SessionLaunch {
  const epic = scopeEpic(opts.scope ?? GOAL_PM_SCOPE);
  return {
    step: "pm",
    iteration: opts.iteration,
    ...(epic !== undefined ? { epic } : {}),
    ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
  };
}

/** True when the derive turn of this iteration must start fresh. */
export async function pmFreshSession(
  runtime: KernelRuntime,
  opts: PmDeriveOpts,
  session: SessionRef,
  baselineIteration: number,
): Promise<boolean> {
  const process = runtime.configs.process;
  if (!process.freshSessionWhen?.pm?.length) return false;
  const launch = pmDeriveLaunch(opts);
  // The first PM to derive in a saga copies other scopes' older handles
  // into this iteration's baseline. Only their own turns advance them.
  if (baselineIteration === opts.iteration) {
    const record = lastSessionRecord(
      await runtime.store.listRecords(),
      (r) =>
        r.step === launch.step &&
        r.architect === launch.epic &&
        r.session?.id === session.id &&
        r.session.harness === session.harness,
    );
    if (record) baselineIteration = record.iteration;
  }
  return freshSession(process, launch, baselineIteration);
}

/** True when a later derive may resume this turn's session. */
export function pmSessionReusable(
  runtime: KernelRuntime,
  opts: PmDeriveOpts,
): boolean {
  return canReuseNextIteration(runtime.configs.process, pmDeriveLaunch(opts));
}

/**
 * The first derive turn of an iteration continues the accepted session of the
 * last derived plan, compacted at that turn's acceptance. Retries start de
 * novo, and a harness that cannot resume the recorded session starts de novo
 * with the plan diff.
 */
export async function priorPmSession(
  runtime: KernelRuntime,
  setup: Pick<PmTurnSetup, "priorSession" | "iteration">,
  target: TurnTarget,
): Promise<{ session?: SessionRef; dropped?: SessionRef }> {
  if (!setup.priorSession) {
    return {};
  }
  return resolveResumableRef(
    runtime,
    setup.priorSession,
    target,
    `the PM derive turn for iteration ${setup.iteration}`,
  );
}
