/** A list is OR; fields within a clause are AND. Arrays replace cleanly in an overlay. */
import { z } from "zod";
import type { SessionLaunch } from "./session-types.js";
import { ARCHITECT_REASONS, FLOW_PARITIES } from "./types/flow.js";
import { PLAN_CHECK_ORIGINS } from "./types/records.js";
import type { ProcessConfig } from "./types.js";

const sessionCondition = z.strictObject({
  newIteration: z.boolean().optional(),
  parity: z.enum(FLOW_PARITIES).optional(),
  scope: z.enum(["goal", "epic"]).optional(),
  reason: z.enum(ARCHITECT_REASONS).optional(),
  reviewer: z.string().min(1).optional(),
  origin: z.enum(PLAN_CHECK_ORIGINS).optional(),
  dagExhausted: z.boolean().optional(),
});

export const freshSessionWhenSchema = z.record(
  z.string().min(1),
  z.array(sessionCondition),
);

export function freshSession(
  process: ProcessConfig,
  launch: SessionLaunch,
  priorIteration: number,
): boolean {
  const policies = process.freshSessionWhen;
  const clauses =
    policies && Object.hasOwn(policies, launch.step)
      ? policies[launch.step]
      : undefined;
  if (!clauses?.length) return false;
  const { iteration, epic, reason, reviewer, origin } = launch;
  const exhausted =
    launch.dagExhausted ?? (origin === "wave-end" || origin === "boundary");
  return clauses.some(
    (rule) =>
      (rule.newIteration === undefined ||
        rule.newIteration === (iteration !== priorIteration)) &&
      (rule.parity === undefined ||
        rule.parity === (iteration % 2 === 0 ? "even" : "odd")) &&
      (rule.scope === undefined || rule.scope === (epic ? "epic" : "goal")) &&
      (rule.reason === undefined || rule.reason === reason) &&
      (rule.reviewer === undefined || rule.reviewer === reviewer) &&
      (rule.origin === undefined || rule.origin === origin) &&
      (rule.dagExhausted === undefined ||
        (origin !== undefined && rule.dagExhausted === exhausted)),
  );
}

/** A later consult's trigger is not yet known. A step may skip an iteration. */
export function canReuseNextIteration(
  process: ProcessConfig,
  launch: SessionLaunch,
): boolean {
  if (!process.freshSessionWhen?.[launch.step]?.length) return true;
  for (const reason of ARCHITECT_REASONS) {
    if (reason === "initial") continue;
    for (let offset = 1; offset <= 2; offset++) {
      const iteration = launch.iteration + offset;
      if (
        !freshSession(
          process,
          { ...launch, iteration, reason },
          launch.iteration,
        )
      )
        return true;
    }
  }
  return false;
}

/** A tech lead may be called again within this iteration or after a consult. */
export function canReuseTechLead(
  process: ProcessConfig,
  launch: SessionLaunch,
): boolean {
  if (!process.freshSessionWhen?.[launch.step]?.length) return true;
  for (const origin of PLAN_CHECK_ORIGINS) {
    if (launch.epic && origin !== "boundary" && origin !== "item-reject")
      continue;
    for (let offset = 0; offset <= 2; offset++) {
      const iteration = launch.iteration + offset;
      const next = { ...launch, iteration, origin, dagExhausted: undefined };
      if (!freshSession(process, next, launch.iteration)) return true;
      if (
        origin === "boundary" &&
        !freshSession(
          process,
          { ...next, dagExhausted: false },
          launch.iteration,
        )
      )
        return true;
    }
  }
  return false;
}
