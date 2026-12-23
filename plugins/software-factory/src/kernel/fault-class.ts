/**
 * The one fault classifier for wait-and-retry sites: dispatch's wave end and
 * the launch loop both ask here whether an infrastructure fault is worth
 * waiting out. This classifier and the harness retry share the one outage
 * policy (`isOutageFault` in harness/fallback.ts): outages wait at a
 * wait-and-retry site up to the launch's total infra-wait limit. A crash-class
 * fault is never wait-retried: dispatch
 * routes a kernel exception to the infra agent once (dispatch-start) and
 * otherwise the fault ends the wave as a resumable infra stop.
 *
 * The single policy is defined once in the harness and applied here and at
 * immediate retries alike.
 */
import { isOutageFault } from "../harness/fallback.js";
import type { BoundaryResult } from "./boundary-types.js";
import type { DispatchState, InfraFault } from "./dispatch-types.js";
import type { DispatchResult } from "./dispatch-types.js";
import type { FrontResult } from "./front-types.js";

/**
 * Classifies one infra cause for wait-and-retry. Accepts bare stop causes
 * (`auth`) and stored fault strings (`auth: <details>`, `crash: <message>`)
 * alike: the head and a readiness-timeout detail decide. An outage waits up to
 * the launch's infra-wait limit; a crash is never wait-retried and ends as a
 * resumable infra stop (dispatch routes a kernel exception to the infra
 * agent once, in dispatch-start).
 */
export function classifyInfraFault(cause: string): "outage" | "crash" {
  const at = cause.indexOf(":");
  const head = (at < 0 ? cause : cause.slice(0, at)).trim();
  const details = at < 0 ? undefined : cause.slice(at + 1).trim();
  return isOutageFault(head, details) ? "outage" : "crash";
}

/**
 * Whether the launch's infra stop is outage-class and worth wait-and-retry.
 * Dispatch's joined per-slug causes arrive pre-classified on the result; the
 * boundary carries its typed stop; the front carries its turn's stop cause
 * beside its rendered text. Anything else (a missing gate, an unknown shape)
 * is deterministic and never waits.
 */
export function isLaunchInfraOutage(opts: {
  front: FrontResult;
  boundary?: BoundaryResult;
  dispatched?: DispatchResult;
}): boolean {
  if (opts.dispatched?.reason === "infra")
    return opts.dispatched.infraOutage ?? false;
  const stop = opts.boundary?.stop;
  if (stop) return isOutageFault(stop.cause, stop.details);
  if (opts.front.action === "infra")
    return isOutageFault(
      opts.front.stopCause ?? opts.front.cause ?? "",
      opts.front.stopDetails,
    );
  return false;
}

/** True when at least one fault is outage-class and worth wait-and-retry. */
export function hasOutageFault(faults: Iterable<InfraFault>): boolean {
  for (const fault of faults) {
    if (classifyInfraFault(fault.cause) === "outage") return true;
  }
  return false;
}

/**
 * The faults one wait-and-retry pause covers: the outages. Empty when the
 * wave ends instead of waiting.
 */
export async function retryableInfraFaults(
  state: DispatchState,
): Promise<{ slug: string; fault: InfraFault }[]> {
  return [...state.infra.entries()]
    .filter(([, fault]) => classifyInfraFault(fault.cause) === "outage")
    .map(([slug, fault]) => ({ slug, fault }));
}
