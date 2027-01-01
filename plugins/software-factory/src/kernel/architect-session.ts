import { createHash } from "node:crypto";
import fs from "node:fs";
import type { SessionRef } from "../harness/types.js";
import { lastSessionRecord } from "./agent-session.js";
import type { TurnTarget } from "./flow-context.js";
import { resolveResumableRef } from "./sessions.js";
import { canReuseNextIteration, freshSession } from "./session-policy.js";
import type { SessionLaunch } from "./session-types.js";
import { MAIN_ARCHITECT } from "./tasks.js";
import type {
  ArchitectureFlow,
  KernelRuntime,
  Outcome,
  StepRecord,
} from "./types.js";

/**
 * The pre-turn plan bytes, hashed. Null when the plan is missing or unreadable
 * before the turn, so a turn that creates it counts as an edit.
 */
export function snapshotPlan(planPath: string | undefined): string | null {
  if (!planPath) return null;
  try {
    return createHash("sha256").update(fs.readFileSync(planPath)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * The boundary blocks a continue with no plan edit on disk; the delivery guard
 * moves that failure into the turn so one repair ask can still deliver it.
 * Done and blocked stop the goal and need no plan. The snapshot is taken once
 * before the first attempt, so the repair turn compares against the pre-turn
 * plan: an edit or a newly created plan delivers, a byte-identical plan fails.
 * The boundary's post-turn check calls this same rule as a backstop for a
 * halted turn that kept its continue decision.
 */
export function missingPlanFinding(
  planPath: string | undefined,
  decision: Outcome["decision"],
  beforeHash: string | null,
  who = "architect",
): string | null {
  if (decision !== "continue") return null;
  if (!planPath) return null;
  const afterHash = snapshotPlan(planPath);
  if (afterHash === null) {
    return (
      `${who} continued but ${planPath} does not exist; ` +
      "the deliverable is a plan edit or a stop decision"
    );
  }
  if (afterHash === beforeHash) {
    return (
      `${who} continued but ${planPath} is unchanged since the turn started; ` +
      "the deliverable is a plan edit or a stop decision"
    );
  }
  return null;
}

/** Script record: the flow's exit compacted an architect session no settle did; it carries the compacted ref and the compaction's usage. */
export const ARCHITECT_COMPACT_STEP = "architect-compact";

/** Step ids the running flow runs on the architect's own session. */
function architectSessionSteps(
  flow: ArchitectureFlow | undefined,
): ReadonlySet<string> {
  return new Set(
    (flow?.steps ?? []).filter((step) => step.session).map((step) => step.id),
  );
}

/**
 * The boundary records that own a plan scope: the main architect's `architect`
 * turn (any step sharing its session, and the `architect-compact` record that
 * persists the flow-exit compaction), or one epic's `subarchitect` consult. The plan-review return continues
 * its plan's owner, so this selects exactly what that owner's own turn resumes;
 * two subarchitects never resume each other and an epic never the main one.
 */
export function planOwnerSelector(
  flow: ArchitectureFlow | undefined,
  architect: string | undefined,
): (record: StepRecord) => boolean {
  const owner = architect ?? MAIN_ARCHITECT;
  const sharing = architectSessionSteps(flow);
  return owner === MAIN_ARCHITECT
    ? (record) =>
        !record.slug &&
        (record.step === "architect" ||
          record.step === ARCHITECT_COMPACT_STEP ||
          sharing.has(record.step) ||
          (record.step === "planreturn" &&
            (record.architect ?? MAIN_ARCHITECT) === owner))
    : (record) =>
        !record.slug &&
        (record.step === "subarchitect" || record.step === "planreturn") &&
        record.architect === owner;
}

/** A technical return can reuse the plan owner's session before the next consult. */
export function ownerCanReuse(
  runtime: KernelRuntime,
  launch: SessionLaunch,
  flow: ArchitectureFlow | undefined,
): boolean {
  const process = runtime.configs.process;
  if (canReuseNextIteration(process, launch)) return true;
  if (process.architecture.architectReturn !== "on-technical-concerns")
    return false;
  const steps = flow?.steps ?? [];
  const top = steps.findIndex((step) => step.id === "architect");
  const canReview = steps.some(
    (step, index) =>
      step.id === "planreview" ||
      (!launch.epic && index > top && step.id !== "pm"),
  );
  return (
    canReview &&
    !freshSession(process, { ...launch, step: "planreturn" }, launch.iteration)
  );
}

/** The latest ended agent session matching `select`, for target/resume alignment. */
export function lastOwnerSession(
  records: readonly StepRecord[],
  select: (record: StepRecord) => boolean,
): SessionRef | undefined {
  return lastSessionRecord(records, select)?.session;
}

/**
 * The session ref is re-derived from the last record the selector names, never
 * kept in memory: a relaunch reads it off disk. A first turn has no prior and
 * starts de novo silently; a prior that cannot be resumed is logged naming the
 * turn and the blocker, then the turn starts de novo. Resume is cwd- and
 * model-bound, and only when the harness says it can and the run config's
 * portability graph admits the recorded harness's session.
 */
/**
 * Re-derives the last owner session and reports whether `target` can resume
 * it, returning the declined ref as `dropped` so fresh turns select
 * `resumed-denovo` instead of `initial`.
 */
export async function resolveResumableSession(
  runtime: KernelRuntime,
  records: readonly StepRecord[],
  select: (record: StepRecord) => boolean,
  target: Pick<TurnTarget, "harness" | "model">,
  who: string,
): Promise<{ session?: SessionRef; dropped?: SessionRef }> {
  const session = lastOwnerSession(records, select);
  if (!session) return {};
  return resolveResumableRef(runtime, session, target, who);
}

export async function resumableSession(
  runtime: KernelRuntime,
  records: readonly StepRecord[],
  select: (record: StepRecord) => boolean,
  target: Pick<TurnTarget, "harness" | "model">,
  who: string,
): Promise<SessionRef | undefined> {
  return (await resolveResumableSession(runtime, records, select, target, who))
    .session;
}
