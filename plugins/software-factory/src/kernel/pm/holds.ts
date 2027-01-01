import type { StepEnv } from "../acceptance/types.js";
import yaml from "yaml";
import { CICD_ESCALATION_STEP } from "../cicd-repair-types.js";
import type { ConcernHoldRef } from "../concern-disposition-types.js";
import {
  type DerivedConcern,
  deriveConcerns,
} from "../concern-dispositions.js";
import { resolveConcernRef } from "../concern-identities.js";
import { openConcerns } from "../context-pack/misc.js";
import type { ForwardedConcern } from "../context-pack/types.js";
import { type OpenDebt, partitionDebts } from "../derive.js";
import { expireHold, selfHeldSlugs } from "../mailbox.js";
import type {
  FlowDefinition,
  State,
  SteerRoute,
  StepRecord,
  TaskFile,
} from "../types.js";
import { createPmConcernGate } from "./concern-filter.js";
import type { ConcernBatch, ConcernHoldProblem } from "./types.js";

type ParsedHold =
  | { status: "missing" }
  | { status: "bad"; message: string }
  | {
      status: "ok";
      name: string;
      slugs: unknown;
      goal: unknown;
      closed: unknown;
    };

async function parseHoldFile(
  runtime: StepEnv,
  steerId: string,
): Promise<ParsedHold> {
  const candidates = [`${steerId}.yaml`, `${steerId}.yml`];
  let found: { name: string; text: string } | undefined;
  for (const candidate of candidates) {
    const text = await runtime.store.mailbox.read("holds", candidate);
    if (text !== null) {
      found = { name: candidate, text };
      break;
    }
  }
  if (!found) return { status: "missing" };
  const { name, text } = found;
  let parsed: unknown;
  try {
    parsed = yaml.parse(text);
  } catch (err) {
    return { status: "bad", message: (err as Error).message };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { status: "bad", message: "hold is not a mapping" };
  }
  const { slugs, goal, closed } = parsed as {
    slugs?: unknown;
    goal?: unknown;
    closed?: unknown;
  };
  return { status: "ok", name, slugs, goal, closed };
}

export async function stallHoldProblem(
  runtime: StepEnv,
  steerId: string,
): Promise<string | undefined> {
  const hold = await parseHoldFile(runtime, steerId);
  if (hold.status === "missing") {
    return `stall steer "${steerId}" has no hold file; a stall drains the goal with goal: true`;
  }
  if (hold.status === "bad") {
    return `stall steer "${steerId}" hold is not valid YAML: ${hold.message}`;
  }
  if (hold.goal !== true) {
    return `stall steer "${steerId}" hold has no goal: true; a stall drains the goal`;
  }
  return undefined;
}

export async function architectHoldProblem(
  runtime: StepEnv,
  steerId: string,
  label: "intent" | "architect" = "architect",
): Promise<string | undefined> {
  const hold = await parseHoldFile(runtime, steerId);
  if (hold.status === "missing") return undefined;
  if (hold.status === "bad") {
    return `${label} steer "${steerId}" hold is not valid YAML: ${hold.message}`;
  }
  if (
    !Array.isArray(hold.slugs) ||
    !hold.slugs.every((slug) => typeof slug === "string")
  ) {
    return `${label} steer "${steerId}" hold slugs must be a list of task slugs; a ${label} steer that voids nothing holds nothing with slugs: []`;
  }
  if (hold.goal !== false) {
    return `${label} steer "${steerId}" hold has no goal: false; goal: true stays reserved for stall`;
  }
  return undefined;
}

/**
 * A hold that names a task its own steer created. The steer stays pending
 * until its spike task ends, and the held task never starts: the two wait on
 * each other, so the hold must be refused instead of written.
 */
export async function selfHoldProblem(
  runtime: StepEnv,
  steerId: string,
  tasks: readonly TaskFile[],
): Promise<string | undefined> {
  const hold = await parseHoldFile(runtime, steerId);
  if (hold.status !== "ok" || !Array.isArray(hold.slugs)) return undefined;
  const slugs = hold.slugs.filter(
    (slug): slug is string => typeof slug === "string",
  );
  const own = selfHeldSlugs(steerId, slugs, tasks);
  if (own.length === 0) return undefined;
  return `steer "${steerId}" hold names task(s) it creates: ${own.join(", ")}; a steer never holds its own task — leave those slugs out of the hold`;
}

/** Names of PM closes that new evidence overtook: they judge nothing any more. */
export function overtakenMarks(
  records: readonly StepRecord[],
  holds: readonly ConcernHoldRef[],
  tasks?: readonly TaskFile[],
  flows?: Readonly<Record<string, FlowDefinition>>,
): ReadonlySet<string> {
  if (!holds.some((hold) => hold.closed !== undefined)) return new Set();
  return deriveConcerns(records, { tasks, holds, flows }).overtakenCloses;
}

/**
 * The hold names whose judgement still stands: every hold except an overtaken
 * close, so the reopened concern is judged again.
 */
export function standingMarks(
  records: readonly StepRecord[],
  holds: readonly ConcernHoldRef[],
  tasks?: readonly TaskFile[],
  flows?: Readonly<Record<string, FlowDefinition>>,
): Set<string> {
  const overtaken = overtakenMarks(records, holds, tasks, flows);
  return new Set(
    holds.map((hold) => hold.steer).filter((name) => !overtaken.has(name)),
  );
}

/**
 * The open concerns the concern turn has not marked yet. A hold file named by
 * the concern's id is its mark — the tasks it blocks, or `slugs: []` when it
 * blocks nothing — so a judged concern is never asked again and its place in
 * the pack is unchanged. The alias closure includes forward incarnations:
 * judging a concern also counts its whole forward-by-id chain as judged.
 * Concerns whose standing disposition is `plan-checker` are excluded: a
 * chained upscope is the plan checker's to judge, so there is no PM
 * follow-up or forward for it. A concern whose standing disposition is
 * `architect` is also excluded: that kind here comes from an explicit
 * checker escalation (PM forwards are hold files, already judged), so it
 * must never re-enter the PM queue where a fold or close could preempt its
 * once-delivery to the architect. A concern raised inside a task flow waits
 * until the last step that filters it answers at the task's current revision
 * (or the task ends); gating problems and `moot` endings go at once. `holds`
 * lets a concern a PM close no longer covers show that close.
 */
export function concernsToJudge(
  records: readonly StepRecord[],
  judged: ReadonlySet<string>,
  tasks?: readonly TaskFile[],
  flows?: Readonly<Record<string, FlowDefinition>>,
  holds: readonly ConcernHoldRef[] = [],
): ForwardedConcern[] {
  const { aliases, dispositions, concerns } = deriveConcerns(records, {
    tasks,
    flows,
    holds,
  });
  const readyForPm = createPmConcernGate(records, tasks, flows);
  const resolved = new Set(judged);
  for (const name of judged)
    for (const id of resolveConcernRef(aliases, name)) resolved.add(id);
  return openConcerns(records, tasks, holds, undefined, flows).filter(
    (concern) =>
      !resolved.has(concern.id) &&
      dispositions.get(concern.id)?.kind !== "plan-checker" &&
      dispositions.get(concern.id)?.kind !== "architect" &&
      readyForPm(concerns.get(concern.id)),
  );
}

/**
 * A concern a concern turn listed carries a disposition: a hold file named by
 * the concern's id (`goal: false` naming only tasks on disk, `goal: true` when
 * it gates the development lane, with `closed` to close it) or a task that
 * cites its id. A concern with neither is reported as unjudged so the caller
 * can keep the turn's validated judgements and defer it, instead of rejecting
 * the rung over it.
 */
export async function concernHoldProblem(
  runtime: StepEnv,
  concern: ForwardedConcern,
  tasks: readonly TaskFile[],
  cited: ReadonlySet<string>,
  overtaken: ReadonlySet<string>,
): Promise<ConcernHoldProblem | undefined> {
  const hold = await parseHoldFile(runtime, concern.id);
  if (hold.status === "missing") {
    if (cited.has(concern.id)) return undefined;
    return {
      message: `concern ${concern.id} is left unjudged; fold it into a task that cites its id, close or forward it with \`${concern.id}.yaml\` (\`slugs: []\`, \`goal: false\`, plus \`closed: <reason>\` to close), or block with a hold naming the tasks it withholds`,
      unjudged: true,
    };
  }
  if (hold.status === "bad") {
    return {
      message: `concern ${concern.id} hold is not valid YAML: ${hold.message}`,
      unjudged: false,
    };
  }
  if (
    !Array.isArray(hold.slugs) ||
    !hold.slugs.every((slug) => typeof slug === "string")
  ) {
    return {
      message: `concern ${concern.id} hold slugs must be a list of task slugs; a concern that blocks nothing holds nothing with slugs: []`,
      unjudged: false,
    };
  }
  if (hold.goal !== false && hold.goal !== true) {
    return {
      message: `concern ${concern.id} hold has no goal boolean; goal: false names withheld tasks, goal: true gates the development lane until the concern is resolved`,
      unjudged: false,
    };
  }
  if (hold.closed !== undefined) {
    if (typeof hold.closed !== "string" || !hold.closed.trim()) {
      return {
        message: `concern ${concern.id} hold "closed" must be a non-empty reason`,
        unjudged: false,
      };
    }
    if (hold.slugs.length > 0) {
      return {
        message: `concern ${concern.id} hold is closed and also blocks tasks; a closed concern blocks nothing, so use slugs: []`,
        unjudged: false,
      };
    }
    if (hold.goal !== false) {
      return {
        message: `concern ${concern.id} hold is closed and cannot gate development; a closed concern blocks nothing, so use goal: false`,
        unjudged: false,
      };
    }
  }
  const known = new Set(tasks.map((task) => task.slug));
  const unknown = hold.slugs.filter(
    (slug): slug is string => typeof slug === "string" && !known.has(slug),
  );
  if (unknown.length > 0) {
    return {
      message: `concern ${concern.id} hold names unknown task(s): ${unknown.join(", ")}; name only tasks on disk`,
      unjudged: false,
    };
  }
  if (overtaken.has(concern.id) && !cited.has(concern.id)) {
    return {
      message: `concern ${concern.id} was reopened by new evidence after the close in \`${hold.name}\`; rewrite that hold, without \`closedAt\`, to judge it again`,
      unjudged: true,
    };
  }
  return undefined;
}

/**
 * Open debts the concern turn has not judged yet: a hold file named by the
 * debt's id marks a debt the PM already saw and left open for the architect.
 */
export function debtsToJudge(
  records: readonly StepRecord[],
  judged: ReadonlySet<string>,
  tasks?: readonly TaskFile[],
  holds: readonly ConcernHoldRef[] = [],
): OpenDebt[] {
  return partitionDebts(records, undefined, tasks, holds).open.filter(
    (debt) => !debt.id || !judged.has(debt.id),
  );
}

/**
 * Sizes one concern turn against the PM prompt: the pm template is ~11KB and a
 * median concern brief line (historic median text plus evidence) is ~0.6KB, so
 * 25 items keep the batch near the template's own size while bounding one
 * turn's prompt and judgement load; later turns take the rest.
 */
export const CONCERN_TURN_BATCH = 25;

/**
 * Whether a concern takes the fast path: an upscope always does, a
 * cicd-escalation (any raiser whose step is CICD_ESCALATION_STEP) always
 * does, and any other concern does when one of its raisers blocks a
 * pending dependent. This is also the batch ordering's blocking tier.
 */
export function isFastPathConcern(
  concern: Pick<DerivedConcern, "kind" | "open" | "raisers">,
  blocking: ReadonlySet<string>,
): boolean {
  if (concern.kind === "upscope") return true;
  if (concern.open === false) return false;
  if (concern.raisers.some((raiser) => raiser.step === CICD_ESCALATION_STEP))
    return true;
  return concern.raisers.some(
    (raiser) => raiser.slug !== undefined && blocking.has(raiser.slug),
  );
}

/**
 * Raiser slugs that are blocking in the snapshot. Ready dependents keep
 * their direct deps blocking (a ready task still depends on the raiser's
 * landed work), so every dep of a ready task counts. Pending dependents
 * count only a sole unresolved dep: merged and finished dependencies count
 * as resolved, so a pending dependent whose every other dependency has
 * merged or finished makes its sole remaining raiser blocking; a dependency
 * with no task in the snapshot is still unresolved.
 */
export function blockingRaisers(snapshot: Pick<State, "tasks">): Set<string> {
  const out = new Set<string>();
  for (const task of Object.values(snapshot.tasks)) {
    if (task.status === "ready") {
      for (const dep of task.deps ?? []) out.add(dep);
      continue;
    }
    if (task.status !== "pending") continue;
    const unresolved = [
      ...new Set(
        (task.deps ?? []).filter(
          (dep) =>
            snapshot.tasks[dep]?.status !== "merged" &&
            snapshot.tasks[dep]?.status !== "finished",
        ),
      ),
    ];
    const [only] = unresolved;
    if (unresolved.length === 1 && only !== undefined) out.add(only);
  }
  return out;
}

/**
 * The items one concern turn takes: blocking-first, then `firstSeq` ascending
 * (debts by `seq`), ties keeping the original order with concerns before
 * debts, and at most CONCERN_TURN_BATCH. Only concerns can take the fast path.
 * Unlisted items stay unmarked for later turns.
 *
 * Owned debts need no judgement but are listed whole in the brief, so they are
 * capped at the same count (oldest first) and their overflow joins the
 * remainder count, keeping the turn's prompt bounded as open work grows.
 */
export function concernTurnBatch(
  concerns: readonly ForwardedConcern[],
  debts: readonly OpenDebt[],
  owned: readonly { debt: OpenDebt; slug: string }[] = [],
  derived: ReadonlyMap<string, DerivedConcern>,
  state: Pick<State, "tasks">,
): ConcernBatch {
  const total = concerns.length + debts.length;
  const cappedOwned = [...owned]
    .sort((a, b) => a.debt.seq - b.debt.seq)
    .slice(0, CONCERN_TURN_BATCH);
  const ownedOverflow = Math.max(0, owned.length - CONCERN_TURN_BATCH);
  if (total <= CONCERN_TURN_BATCH) {
    return {
      concerns: [...concerns],
      debts: [...debts],
      owned: cappedOwned,
      remainder: ownedOverflow,
    };
  }
  const blocking = blockingRaisers(state);
  type ConcernItem = {
    kind: "concern";
    order: number;
    firstSeq: number;
    fast: boolean;
    concern: ForwardedConcern;
  };
  type DebtItem = {
    kind: "debt";
    order: number;
    firstSeq: number;
    fast: boolean;
    debt: OpenDebt;
  };
  const items: (ConcernItem | DebtItem)[] = [
    ...concerns.map((concern, index): ConcernItem => {
      const detail = derived.get(concern.id);
      return {
        kind: "concern",
        order: index,
        firstSeq: detail?.firstSeq ?? Number.POSITIVE_INFINITY,
        fast: detail ? isFastPathConcern(detail, blocking) : false,
        concern,
      };
    }),
    ...debts.map(
      (debt, index): DebtItem => ({
        kind: "debt",
        order: concerns.length + index,
        firstSeq: debt.seq,
        fast: false,
        debt,
      }),
    ),
  ];
  items.sort(
    (a, b) =>
      Number(b.fast) - Number(a.fast) ||
      a.firstSeq - b.firstSeq ||
      a.order - b.order,
  );
  const batch = items.slice(0, CONCERN_TURN_BATCH);
  return {
    concerns: batch.flatMap((item) =>
      item.kind === "concern" ? [item.concern] : [],
    ),
    debts: batch.flatMap((item) => (item.kind === "debt" ? [item.debt] : [])),
    owned: cappedOwned,
    remainder: total - batch.length + ownedOverflow,
  };
}

/** The debts an open task owns by citation: shown in the brief, never judged. */
export async function ownedDebts(
  runtime: StepEnv,
  records?: readonly StepRecord[],
  tasks?: readonly TaskFile[],
): Promise<{ debt: OpenDebt; slug: string }[]> {
  const recs = records ?? (await runtime.store.listRecords());
  const taskFiles = tasks ?? (await runtime.store.listTasks());
  return partitionDebts(recs, undefined, taskFiles).owned;
}

/** Drops this turn's marks of the listed concerns and debts. A rejected rung's marks are the marks of a decision the kernel did not take, so they must not hold any task or keep any item judged: the next rung marks the same items again. Holds whose ids are in `presentBefore` predate this turn — another writer's marks — and are never expired by this turn's rollback. */
export async function expireTurnHolds(
  runtime: StepEnv,
  ids: readonly string[],
  presentBefore?: ReadonlySet<string>,
): Promise<void> {
  for (const id of ids) {
    if (presentBefore?.has(id)) continue;
    await expireHold(runtime.store, id);
  }
}

export async function ensureSteerHold(
  runtime: StepEnv,
  steerId: string,
  route: SteerRoute,
): Promise<void> {
  for (const name of [`${steerId}.yaml`, `${steerId}.yml`]) {
    if ((await runtime.store.mailbox.read("holds", name)) !== null) return;
  }
  const goal = route === "stall";
  await runtime.store.mailbox.write(
    "holds",
    `${steerId}.yaml`,
    `slugs: []\ngoal: ${goal}\n`,
  );
}

/** Whether a hold file names this concern or steer. */
export async function holdPresent(
  runtime: StepEnv,
  id: string,
): Promise<boolean> {
  return (await parseHoldFile(runtime, id)).status !== "missing";
}
