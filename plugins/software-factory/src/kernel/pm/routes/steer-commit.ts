import { carryIntentSteers } from "../../intent.js";
import {
  answerFromStoredRoute,
  formatSteerRoute,
  type Steer,
} from "../../mailbox.js";
import { scriptMeta } from "../../record.js";
import type { KernelRuntime, Outcome } from "../../types.js";
import { ensureSteerHold } from "../holds.js";
import { scopeEpic } from "../scope.js";
import type { PmScope } from "../types.js";

/**
 * Carries every accepted intent steer into the goal's intent before anything
 * else reads it: the edit lands now, and the next boundary shows the architect
 * the diff and the steer. The boundary retries only a route that crashed
 * between its commit and this turn.
 */
export async function carryAcceptedIntents(
  runtime: KernelRuntime,
  iteration: number,
  claim: ReadonlyMap<string, Steer>,
  accepted: NonNullable<Outcome["steerRoutes"]>,
): Promise<Awaited<ReturnType<typeof carryIntentSteers>> | undefined> {
  const intentRoutes = accepted.filter((entry) => entry.route === "intent");
  if (intentRoutes.length === 0) return undefined;
  return carryIntentSteers(runtime, {
    iteration,
    steers: intentRoutes.flatMap((entry) => {
      const steer = claim.get(entry.steer);
      return steer ? [steer] : [];
    }),
    routes: new Map(
      intentRoutes.map((entry) => [entry.steer, { route: entry.route }]),
    ),
    records: await runtime.store.listRecords(),
  });
}

/**
 * Commits a validated route set: one script record, then each route's answer
 * or hold. The boundary reads routes from this record only, never from the
 * agent rung outcomes: a failed rung's routes die with its rollback.
 */
export async function commitSteerRoutes(
  runtime: KernelRuntime,
  iteration: number,
  scope: PmScope | undefined,
  claim: ReadonlyMap<string, Steer>,
  routes: NonNullable<Outcome["steerRoutes"]>,
  round: number,
): Promise<NonNullable<Outcome["steerRoutes"]>> {
  const accepted = [...routes].sort((a, b) => a.steer.localeCompare(b.steer));
  const architect = scopeEpic(scope ?? { kind: "goal" });
  await runtime.store.appendRecord(
    scriptMeta(iteration, "steer-routes", {
      round,
      ...(architect ? { architect } : {}),
    }),
    {
      ok: true,
      outcome: {
        status: "done",
        summary: `steer routes: ${accepted.map((entry) => `${entry.steer}=${formatSteerRoute(entry.route)}`).join(", ")}`,
        concerns: [],
        forward: [],
        steerRoutes: accepted,
      },
    },
  );
  for (const entry of routes) {
    const steer = claim.get(entry.steer);
    if (!steer) continue;
    if (entry.route === "task") {
      await answerFromStoredRoute(
        runtime.store,
        steer,
        entry.answer?.trim() ?? "",
      );
    } else {
      await ensureSteerHold(runtime, steer.id, entry.route);
    }
  }
  return accepted;
}
