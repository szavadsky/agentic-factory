/**
 * The one classification of an agent turn result, consumed by every
 * orchestration caller, and the outage wait-retry those callers share:
 * an outage (a harness-reported infra stop `isOutageStop` names,
 * including readiness timeouts) waits
 * out the launch's infra pause and reruns the same step, so the step's
 * result is the rerun's, never a demotion of the outage to "ran, nothing
 * to say". A non-outage stop with no delivered outcome is failed, with
 * the stop as evidence. When retries cannot continue (infra mode is
 * `stop`, an owner-only fault is present, or the wait ends on the stop
 * file or a signal), the final
 * outage result stands and the caller propagates it as its stop: the
 * launch ends resumably and the step keeps its infra record, never a
 * done outcome it did not earn.
 */

import { isOutageStop } from "../harness/fallback.js";
import type { AgentTurnResult } from "./agent/types.js";
import { formatStop } from "./cause.js";
import { waitForInfraRetry } from "./launch-bounds.js";
import type { OutageStop, TurnClassification } from "./outage-retry-types.js";
import { hasOwnerOnlyFault } from "./owner-only-faults.js";
import type { KernelRuntime } from "./types.js";

export type { OutageStop, TurnClassification } from "./outage-retry-types.js";

/**
 * Classifies one turn result. An outage is detected only from the stop
 * the harness reported (`isOutageStop`, including readiness timeouts); a
 * delivered outcome with a non-outage stop ran. Anything else failed,
 * evidence attached.
 */
export function classifyTurn(result: AgentTurnResult): TurnClassification {
  const stop = result.record.stop;
  if (stop?.kind === "infra" && isOutageStop(stop)) {
    return {
      kind: "outage",
      cause: stop.cause,
      ...(stop.details ? { details: stop.details } : {}),
    };
  }
  if (result.outcome) return { kind: "ran", outcome: result.outcome };
  return {
    kind: "failed",
    evidence: formatStop(stop),
  };
}

/** The stop a classification carries into a boundary or wave result. */
export function outageStopOf(
  classification: TurnClassification,
): OutageStop | undefined {
  return classification.kind === "outage"
    ? {
        cause: classification.cause,
        ...(classification.details ? { details: classification.details } : {}),
      }
    : undefined;
}

/** Whether the launch waits out outages (`onInfra: wait-and-retry`). */
function outageWaitEnabled(runtime: KernelRuntime): boolean {
  return runtime.configs.run.onInfra !== "stop";
}

/**
 * Waits out one infra pause for an outage-classified turn. True only
 * when the pause ran out and the same step may rerun; false in `stop`
 * mode, when an owner-only fault is present, and when the stop file,
 * a signal or the wall bound ended the wait. The signal and wall inputs
 * come from the runtime the launch carries.
 */
export async function waitForOutageRetry(
  runtime: KernelRuntime,
): Promise<boolean> {
  if (!outageWaitEnabled(runtime) || hasOwnerOnlyFault(runtime)) return false;
  return (
    (await waitForInfraRetry({
      runtime,
      signals: runtime.signals,
      launchStartedAt: runtime.launchStartedAt,
      sleep: runtime.sleep,
    })) === "retry"
  );
}

/**
 * Runs one step's turn, waiting and rerunning the same turn while it
 * classifies as an outage and the launch waits out outages. `between`
 * runs after each wait, before the rerun (a ladder restoring its
 * snapshot). The final result — ran, failed, or the outage that could
 * not wait — is the caller's to consume through `classifyTurn`.
 */
export async function runWithOutageRetry(
  runtime: KernelRuntime,
  run: () => Promise<AgentTurnResult>,
  between?: () => Promise<void>,
): Promise<AgentTurnResult> {
  let result = await run();
  while (classifyTurn(result).kind === "outage") {
    if (!(await waitForOutageRetry(runtime))) return result;
    await between?.();
    result = await run();
  }
  return result;
}
