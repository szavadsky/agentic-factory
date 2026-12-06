/**
 * The one fault classifier for wait-and-retry sites: dispatch's wave end and
 * the launch loop both ask here whether an infrastructure fault is worth
 * waiting out. Outages (provider-side capacity and credential trouble) wait
 * unbounded; kernel/script exceptions (crashes, timeouts, overflows and other
 * deterministic stops) are bounded per slug by `INFRA_CRASH_LIMIT`, then the
 * slug parks with evidence instead of looping on the operator's wait.
 *
 * This is not the in-wave backoff policy (`isTransientInfraCause`): a short
 * backoff only repays quota/rate/network, while a wait-and-retry pause also
 * outlasts an auth outage — and a pool reset, which is why `unavailable`
 * (every tier exhausted, with stored resets) counts as an outage here.
 */
import { logger } from "../core/logger.js";
import { errorMessage } from "../core/text.js";
import type { BoundaryResult } from "./boundary-types.js";
import { makeCause } from "./cause.js";
import type { DispatchState, InfraFault } from "./dispatch-types.js";
import { appendPark } from "./record.js";
import { taskArchitect } from "./tasks.js";
import type { DispatchResult } from "./dispatch-types.js";
import type { FrontResult } from "./front-types.js";

/** Wait-and-retry cycles one crash-class slug survives before dispatch parks it. */
export const INFRA_CRASH_LIMIT = 2;

/**
 * Classifies one infra cause for wait-and-retry. Accepts bare stop causes
 * (`auth`) and stored fault strings (`auth: <details>`, `crash: <message>`)
 * alike: only the head before the first colon decides. An outage waits
 * unbounded; a crash is bounded per slug, then parked.
 */
export function classifyInfraFault(cause: string): "outage" | "crash" {
  switch (cause.split(":")[0]?.trim() ?? "") {
    case "quota":
    case "rate":
    case "network":
    case "auth":
    case "unavailable":
      return "outage";
    default:
      return "crash";
  }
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
  if (stop) return classifyInfraFault(stop.cause) === "outage";
  if (opts.front.action === "infra")
    return (
      classifyInfraFault(opts.front.stopCause ?? opts.front.cause ?? "") ===
      "outage"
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
 * The faults one wait-and-retry pause covers: parks crash-class slugs past
 * their bound first, then returns the outages and under-bound crashes the
 * wait is for. Empty when the wave ends instead of waiting.
 */
export async function retryableInfraFaults(
  state: DispatchState,
): Promise<{ slug: string; fault: InfraFault }[]> {
  await parkCrashedSlugs(state);
  return [...state.infra.entries()]
    .filter(
      ([slug, fault]) =>
        classifyInfraFault(fault.cause) === "outage" ||
        (state.crashWaits.get(slug) ?? 0) < INFRA_CRASH_LIMIT,
    )
    .map(([slug, fault]) => ({ slug, fault }));
}

/**
 * Parks crash-class slugs past their wait-and-retry bound: a deterministic
 * kernel/script exception ends with evidence, not another wait. Outages and
 * under-bound crashes stay faulted for the wait below. A park the store
 * refuses stays faulted too, so the wave ends as infra instead of swallowing
 * the crash.
 */
async function parkCrashedSlugs(state: DispatchState): Promise<void> {
  const over = [...state.infra.entries()].filter(
    ([slug, fault]) =>
      classifyInfraFault(fault.cause) === "crash" &&
      (state.crashWaits.get(slug) ?? 0) >= INFRA_CRASH_LIMIT,
  );
  if (over.length === 0) return;
  const [tasks, records] = await Promise.all([
    state.runtime.store.listTasks(),
    state.runtime.store.listRecords(),
  ]);
  const files = new Map(tasks.map((task) => [task.slug, task]));
  const rounds = new Map<string, number>();
  for (const rec of records) {
    if (rec.slug === undefined) continue;
    rounds.set(rec.slug, Math.max(rounds.get(rec.slug) ?? 0, rec.round));
  }
  for (const [slug, fault] of over) {
    const file = files.get(slug);
    try {
      await appendPark(
        state.runtime.store,
        {
          iteration: state.iteration,
          slug,
          round: rounds.get(slug) ?? 0,
          revision: file?.revision ?? 0,
          ...(file ? { architect: taskArchitect(file) } : {}),
        },
        makeCause(
          "infra-repeat",
          `${fault.cause}; crashed ${(state.crashWaits.get(slug) ?? 0) + 1} times, wait-and-retry bound ${INFRA_CRASH_LIMIT} reached; parked, not retried`,
        ),
      );
    } catch (err) {
      logger.warn(
        `[factory] crash bound: failed to park "${slug}" after ${(state.crashWaits.get(slug) ?? 0) + 1} crashes: ${errorMessage(err)}; keeping the fault`,
      );
      continue;
    }
    logger.warn(
      `[factory] crash bound: parked "${slug}" after ${(state.crashWaits.get(slug) ?? 0) + 1} crashes: ${fault.cause}`,
    );
    state.infra.delete(slug);
  }
}
