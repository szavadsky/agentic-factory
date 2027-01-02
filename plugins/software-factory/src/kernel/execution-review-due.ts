/**
 * When the tech lead's execution review is due: what happened since his last
 * look adds up to the configured score, something that waits for him holds
 * other work up, or nothing but follow-ups he has to approve could start. A
 * concern that is all that is left goes to his plan check at the wave's end.
 */

import { CICD_ESCALATION_STEP } from "./cicd-repair-types.js";
import type {
  ConcernDerivation,
  DerivedConcern,
} from "./concern-disposition-types.js";
import { deriveConcerns } from "./concern-dispositions.js";
import { milestoneMembers, openTask } from "./derive/shared.js";
import { heldWork, passedConcerns } from "./execution-review-concerns.js";
import {
  isExecutionReviewRecord,
  lastLook,
} from "./execution-review-records.js";
import type {
  ExecutionReviewDue,
  ExecutionReviewDueInput,
} from "./execution-review-types.js";
import { blockingRaisers } from "./pm/holds.js";
import type { StepRecord } from "./types.js";

/**
 * Concerns passed to him since his last look. One that look already showed him
 * waits for the next, so an item he left open never calls him by itself.
 */
function unseenConcerns(
  look: StepRecord | undefined,
  derived: ConcernDerivation,
): DerivedConcern[] {
  const shown = new Set(look?.shownConcerns);
  return passedConcerns(derived).filter(
    ({ id, lastSeq }) => !shown.has(id) || lastSeq > (look?.seq ?? 0),
  );
}

/** Whether the PM derived tasks from a plan an architect has just written. */
function plannedSince(
  look: StepRecord | undefined,
  since: readonly StepRecord[],
): boolean {
  return (
    look !== undefined &&
    !isExecutionReviewRecord(look) &&
    look.launchReason !== "consult" &&
    since.some(
      ({ actor, outcome, step }) =>
        actor === "agent" && step === "pm" && outcome?.status === "done",
    )
  );
}

/** The weighted events since his last look. */
function scoreSince(
  look: StepRecord | undefined,
  { config, records, state, tasks }: ExecutionReviewDueInput,
  derived: ConcernDerivation,
  unseen: readonly DerivedConcern[],
): number {
  if (!config?.at) return 0;
  const from = look?.seq ?? 0;
  const since = records.filter(
    (record) => record.seq > from && record.endedAt !== undefined,
  );
  const landed = since.filter(
    ({ ok, step }) => ok === true && (step === "merge" || step === "finish"),
  );
  const parked = since.filter(({ step }) => step === "park");
  const ended = new Set([...landed, ...parked].map(({ slug }) => slug));
  const milestones = [...milestoneMembers(tasks).values()].filter(
    (members) =>
      members.some((slug) => ended.has(slug)) &&
      members.every((slug) => {
        const task = state.tasks[slug];
        return !openTask(task) || task?.deferred !== undefined;
      }),
  );
  const upscopes = [...derived.concerns.values()].filter(
    (concern) =>
      concern.kind === "upscope" &&
      concern.open !== false &&
      concern.lastSeq > from &&
      !unseen.includes(concern),
  );
  return (
    landed.length * config.ended +
    parked.length * config.parked +
    (unseen.length + upscopes.length) * config.raised +
    milestones.length * config.milestone +
    (plannedSince(look, since) ? config.derived : 0)
  );
}

/** Waiting items that hold other work up: by the PM's mark, or a task others wait for. */
function blockers(
  { followUps, holds, state }: ExecutionReviewDueInput,
  derived: ConcernDerivation,
  unseen: readonly DerivedConcern[],
): string[] {
  const marked = heldWork(derived, holds);
  const waitedFor = blockingRaisers(state);
  return [
    ...[...followUps].filter((slug) => waitedFor.has(slug)),
    ...unseen
      .filter(
        ({ id, raisers }) =>
          marked.has(id) ||
          raisers.some(({ step }) => step === CICD_ESCALATION_STEP),
      )
      .map(({ id }) => id),
  ];
}

/** The score since his last look and, when his review is due, why. */
export function executionReviewDue(
  input: ExecutionReviewDueInput,
): ExecutionReviewDue {
  const { config, flows, followUps, holds, idle, records, tasks } = input;
  const look = lastLook(records);
  const derived = deriveConcerns(records, { tasks, holds, flows });
  const unseen = unseenConcerns(look, derived);
  const score = scoreSince(look, input, derived, unseen);
  if (config?.at && score >= config.at)
    return { score, cause: `score ${score} of ${config.at}` };
  const blocking = blockers(input, derived, unseen);
  if (blocking.length > 0)
    return { score, cause: `${blocking.join(", ")} holds other work up` };
  if (!idle || followUps.size === 0) return { score };
  return { score, cause: `nothing can start but ${[...followUps].join(", ")}` };
}
