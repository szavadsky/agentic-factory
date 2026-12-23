import path from "node:path";
import { logger } from "../../core/logger.js";
import { errorMessage } from "../../core/text.js";
import type { LiveAgents, SessionRef } from "../../harness/types.js";
import { refreshSteerClaim } from "../acceptance/facts.js";
import { type AgentTurnResult, runAgentTurn } from "../agent.js";
import { launchFolderPath, launchIdentityFor } from "../agent/launch-folder.js";
import { compactSession, type TurnTarget } from "../flow-context.js";
import type { Steer } from "../mailbox.js";
import { KERNEL_TURN_STEPS } from "../outcome.js";
import { kernelStepOutcomeSchema } from "../outcome-schemas.js";
import type { KernelRuntime, Outcome, State } from "../types.js";
import { pmTurnVars } from "./prompts.js";
import { GOAL_PM_SCOPE, scopeEpic } from "./scope.js";
import {
  clearPendingTurnSnapshot,
  storePendingTurnSnapshot,
} from "./turn-snapshot.js";
import type {
  PmScope,
  PmTurnInput,
  PmTurnMode,
  RunningSlugs,
  TurnSnapshot,
} from "./types.js";

/** A rung handles one kind of turn; every list it does not handle is `none`. */
export const NO_TURN_INPUTS = {
  steers: "none",
  steersIndex: "none",
  stalls: "none",
  planChecks: "none",
  concerns: "none",
} as const;

/** A delivered derive turn compacts its session, usage included in its record. */
async function compactPmTurn(
  runtime: KernelRuntime,
  outcome: Outcome | undefined,
  live: SessionRef | undefined,
) {
  if (!live || outcome?.status !== "done") return {};
  const compacted = await compactSession(runtime, live);
  if (!compacted) return {};
  return {
    session: compacted.session,
    ...(compacted.usage ? { compactUsage: compacted.usage } : {}),
  };
}

/** Runs one PM rung on the shared prompt contract every route uses. */
export async function runPmTurn(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    state: State;
    cwd: string;
    scope?: PmScope;
    packPath?: string;
  },
  target: TurnTarget,
  input: PmTurnInput,
): Promise<AgentTurnResult> {
  const epic = scopeEpic(opts.scope ?? GOAL_PM_SCOPE);
  const pendingKey = input.snapshot
    ? {
        iteration: opts.iteration,
        round: input.round,
        scope: opts.scope ?? GOAL_PM_SCOPE,
      }
    : undefined;
  if (pendingKey && input.snapshot) {
    await storePendingTurnSnapshot(runtime, pendingKey, input.snapshot);
  }
  try {
    const vars = pmTurnVars(runtime, opts, input);
    return await runAgentTurn(runtime, {
      target,
      cwd: opts.cwd,
      meta: {
        iteration: opts.iteration,
        step: "pm",
        round: input.round,
        ...(epic ? { architect: epic } : {}),
      },
      vars,
      appendTemplates: ["pm-mode"],
      expectation: KERNEL_TURN_STEPS.pm,
      outcomeSchema: kernelStepOutcomeSchema("pm"),
      pmCheck: input.check,
      ...(input.session ? { session: input.session } : {}),
      ...(input.priorSessionDropped ? { priorSessionDropped: true } : {}),
      ...(input.onLive ? { onLive: input.onLive } : {}),
      ...(input.compact
        ? {
            settle: (_record, outcome, live) =>
              compactPmTurn(runtime, outcome, live),
          }
        : {}),
    });
  } finally {
    if (pendingKey) {
      try {
        await clearPendingTurnSnapshot(runtime, pendingKey);
      } catch (error) {
        logger.warn("failed to clear pending PM turn snapshot", {
          stage: "clear-pending-turn-snapshot",
          error: errorMessage(error),
        });
      }
    }
  }
}

/** Carries a steer injected into a live rung into that rung's self-check facts. */
export function refreshPmClaim(
  runtime: KernelRuntime,
  scope: PmScope,
  claim: readonly Steer[],
): void {
  const identity = launchIdentityFor(runtime, {
    step: "pm",
    architect: scopeEpic(scope),
  });
  refreshSteerClaim(
    path.join(launchFolderPath(runtime.paths, identity), "steps", "pm"),
    claim,
  );
}
