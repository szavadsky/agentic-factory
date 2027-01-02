/**
 * When the tech lead's execution review is due: what happened since his last
 * look adds up to the configured score, something that waits for him holds
 * other work up, or nothing but follow-ups he has to approve could start. A
 * concern that is all that is left goes to his plan check at the wave's end.
 */

import { CICD_ESCALATION_STEP } from "./cicd-repair-types.js";
import type { DerivedConcern } from "./concern-disposition-types.js";
import { deriveConcerns } from "./concern-dispositions.js";
import { resolveConcernRef } from "./concern-identities.js";
import { milestoneMembers, openTask } from "./derive/shared.js";
import { lastLook } from "./execution-review-records.js";
import type {
  ExecutionReviewDue,
  ExecutionReviewDueInput,
} from "./execution-review-types.js";
import { blockingRaisers } from "./pm/holds.js";
import type { StepRecord } from "./types.js";

type Derived = ReturnType<typeof deriveConcerns>;

/**
 * Concerns passed to him since his last look. One that look already showed him
 * waits for the next, so an item he left open never calls him by itself.
 */
function waitingConcerns(
  look: StepRecord | undefined,
  derived: Derived,
): DerivedConcern[] {
  const shown = new Set(look?.shownConcerns);
  return [...derived.concerns.values()].filter((concern) => {
    const disposition = derived.dispositions.get(concern.id);
    // The PM's forward and block holds read `architect` without a reason.
    const his =
      disposition?.kind === "tech-lead" ||
      (disposition?.kind === "architect" && disposition.reason === undefined);
    const seen = shown.has(concern.id) && concern.lastSeq <= (look?.seq ?? 0);
    return his && !seen && concern.open !== false && concern.kind !== "debt";
  });
}

/** The weighted events since his last look. */
function scoreSince(
  look: StepRecord | undefined,
  { config, records, state, tasks }: ExecutionReviewDueInput,
  derived: Derived,
  waiting: readonly DerivedConcern[],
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
      !waiting.includes(concern),
  );
  const planned =
    look?.step === "architect" &&
    look.launchReason !== "consult" &&
    since.some(
      ({ actor, outcome, step }) =>
        actor === "agent" && step === "pm" && outcome?.status === "done",
    );
  return (
    landed.length * config.ended +
    parked.length * config.parked +
    (waiting.length + upscopes.length) * config.raised +
    milestones.length * config.milestone +
    (planned ? config.derived : 0)
  );
}

/** Waiting items that hold other work up: by the PM's own mark, or a task others wait for. */
function blockers(
  { followUps, holds = [], state }: ExecutionReviewDueInput,
  derived: Derived,
  concerns: readonly DerivedConcern[],
): string[] {
  const marked = new Set(
    holds
      .filter((hold) => !hold.closed && (hold.goal || hold.slugs.length > 0))
      .flatMap((hold) => resolveConcernRef(derived.aliases, hold.steer)),
  );
  const waitedFor = blockingRaisers(state);
  return [
    ...[...followUps].filter((slug) => waitedFor.has(slug)),
    ...concerns
      .filter(
        ({ id, raisers }) =>
          marked.has(id) ||
          raisers.some(({ step }) => step === CICD_ESCALATION_STEP),
      )
      .map(({ id }) => id),
  ];
}

/** Whether a task runs, or could start without him. */
function otherWorkLeft({
  followUps,
  held,
  running,
  state,
  tasks,
}: ExecutionReviewDueInput): boolean {
  return (
    running ||
    tasks.some(
      ({ promote, slug }) =>
        state.tasks[slug]?.status === "ready" &&
        promote !== true &&
        !followUps.has(slug) &&
        !held?.has(slug),
    )
  );
}

/** The score since his last look and, when his review is due, why. */
export function executionReviewDue(
  input: ExecutionReviewDueInput,
): ExecutionReviewDue {
  const { config, flows, followUps, holds, records, tasks } = input;
  const look = lastLook(records);
  const derived = deriveConcerns(records, { tasks, holds, flows });
  const concerns = waitingConcerns(look, derived);
  const score = scoreSince(look, input, derived, concerns);
  if (config?.at && score >= config.at)
    return { score, cause: `score ${score} of ${config.at}` };
  const blocking = blockers(input, derived, concerns);
  if (blocking.length > 0)
    return { score, cause: `${blocking.join(", ")} holds other work up` };
  if (followUps.size === 0 || otherWorkLeft(input)) return { score };
  return { score, cause: `nothing can start but ${[...followUps].join(", ")}` };
}
