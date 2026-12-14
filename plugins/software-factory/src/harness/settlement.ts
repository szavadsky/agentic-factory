/** A harness's one seam settlement and the result it reports when it fails. */

import { stopDetails } from "./details.js";
import type { AdapterTurnResult, Stop } from "./types.js";

/** How the harness's own stop reads in the settlement failure's details. */
function stopLabel(stop: Stop): string {
  return stop.kind === "infra" ? `infra:${stop.cause}` : stop.kind;
}

/**
 * The result a failed seam settlement returns. The harness's result rides
 * along unchanged — text, usage, session, attempts — and only its stop becomes
 * the infra cause, so the kernel reports an unclean process table instead of
 * accepting the turn, hanging on it, or losing what the turn produced.
 */
export function settlementFailureResult(
  result: AdapterTurnResult,
  failure: Error,
): AdapterTurnResult {
  return {
    ...result,
    stop: {
      kind: "infra",
      cause: "crash",
      details: stopDetails(
        `seam cleanup did not settle after ${stopLabel(result.stop)}: ${failure.message}`,
      ),
    },
  };
}
