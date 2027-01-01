/** Session selection precedes target resolution: a skipped ref must not pin a fallback leg. */
import type { SessionRef } from "../harness/types.js";
import type { AgentTurnSpec } from "./agent/types.js";
import { reloadConfigsIfChanged } from "./config-reload.js";
import { compactSession, type TurnTarget } from "./flow-context.js";
import { freshSession } from "./session-policy.js";
import type { SessionLaunch } from "./session-types.js";
import { resolveResumableRef } from "./sessions.js";
import { MAIN_ARCHITECT } from "./tasks.js";
import type { KernelRuntime, StepRecord } from "./types.js";

export function lastSessionRecord(
  records: readonly StepRecord[],
  select: (record: StepRecord) => boolean,
): StepRecord | undefined {
  let last: StepRecord | undefined;
  for (const record of records) {
    if (
      record.session &&
      record.endedAt &&
      (!last || record.seq > last.seq) &&
      select(record)
    )
      last = record;
  }
  return last;
}

export async function agentSession(
  runtime: KernelRuntime,
  launch: SessionLaunch,
  records: readonly StepRecord[],
  targetFor: (prior?: SessionRef) => TurnTarget,
  select: (record: StepRecord) => boolean = (record) =>
    record.actor === "agent" &&
    !record.slug &&
    record.step === launch.step &&
    (record.architect ?? MAIN_ARCHITECT) === (launch.epic ?? MAIN_ARCHITECT) &&
    (launch.reviewer === undefined || record.alias === launch.reviewer),
  who = `the ${launch.step} turn`,
): Promise<Pick<AgentTurnSpec, "target" | "session" | "priorSessionDropped">> {
  reloadConfigsIfChanged(runtime);
  const prior = lastSessionRecord(records, select);
  if (
    !prior?.session ||
    freshSession(runtime.configs.process, launch, prior.iteration)
  )
    return { target: targetFor() };
  const target = targetFor(prior.session);
  const { session, dropped } = await resolveResumableRef(
    runtime,
    prior.session,
    target,
    who,
  );
  return dropped ? { target, priorSessionDropped: true } : { target, session };
}

export function compactForReuse(
  runtime: KernelRuntime,
): NonNullable<AgentTurnSpec["settle"]> {
  return async (_record, outcome, live) => {
    if (!live || outcome?.status !== "done") return {};
    const compacted = await compactSession(runtime, live);
    if (!compacted) return {};
    return {
      session: compacted.session,
      ...(compacted.usage ? { compactUsage: compacted.usage } : {}),
    };
  };
}
