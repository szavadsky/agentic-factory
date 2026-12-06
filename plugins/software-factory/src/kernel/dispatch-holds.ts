/**
 * The holds a dispatch wave sees: which pending steers still gate a task or
 * the goal, the boundary cause a remaining hold names, and the parks no stall
 * turn has decided yet.
 */
import { makeCause } from "./cause.js";
import { partitionDebts } from "./derive.js";
import type { ActiveHolds } from "./dispatch-types.js";
import { type Hold, readHolds } from "./mailbox.js";
import { STALL_ROUTES_STEP, unmarkedConcerns } from "./pm.js";
import { separateHoldConcern } from "./separate-hold.js";
import type {
  Cause,
  KernelRuntime,
  State,
  StepRecord,
  TaskFile,
} from "./types.js";

/**
 * A hold applies only while its owner still decides something: a steer's hold
 * while the steer is pending (the architect answers it at the boundary and
 * moves it to processed), a concern's hold while the concern is still open.
 * This also keeps a hold file from surviving into later iterations.
 *
 * The value is the owner as the boundary cause names it, so a concern hold
 * reads as a concern and not as a steer id.
 */
export function activeHolds(
  holds: Hold[],
  pending: ReadonlySet<string>,
  openConcerns: ReadonlySet<string>,
): ActiveHolds {
  const slugs = new Map<string, string>();
  let goal: string | undefined;
  for (const hold of holds) {
    const steer = pending.has(hold.steer);
    const concern = separateHoldConcern(hold.steer) ?? hold.steer;
    if (!steer && !openConcerns.has(concern)) continue;
    const owner = steer ? hold.steer : `concern ${concern}`;
    if (steer && hold.goal && goal === undefined) goal = hold.steer;
    for (const slug of hold.slugs) {
      if (!slugs.has(slug)) slugs.set(slug, owner);
    }
  }
  return { slugs, goal };
}

/**
 * Names the steers whose slug holds still gate non-terminal work when dispatch
 * exhausts. A hold that voids every pending task ends the iteration early at
 * the boundary with this cause; a partial hold reports the same way.
 */
export function heldBoundaryCause(
  hold: ActiveHolds,
  state: State,
): Cause | undefined {
  const bySteer = new Map<string, string[]>();
  for (const [slug, steer] of hold.slugs) {
    const status = state.tasks[slug]?.status;
    if (
      status === undefined ||
      status === "merged" ||
      status === "finished" ||
      status === "parked" ||
      status === "cancelled"
    )
      continue;
    const list = bySteer.get(steer) ?? [];
    list.push(slug);
    bySteer.set(steer, list);
  }
  if (bySteer.size === 0) return undefined;
  return makeCause(
    "steer",
    [...bySteer.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([steer, slugs]) => `${steer} holds ${[...slugs].sort().join(", ")}`)
      .join("; "),
  );
}

/**
 * This iteration's parked slugs that no stall turn has answered yet: the
 * first stall-routes record written after a park owns its decision. A failed
 * ladder attempt counts too — the park then goes to the architect — so each
 * park costs at most one PM turn. A slug that parks again after an amended
 * rerun is a new park and gets its own decision; `limits.parkAmends` bounds
 * how many of those decisions may amend it. A retired park is history: the
 * continuation that landed its kept work settles it, so no turn is offered.
 */
export function undecidedParked(
  records: readonly StepRecord[],
  state: State,
  iteration: number,
): string[] {
  const attempts = records
    .filter(
      (record) =>
        record.iteration === iteration &&
        record.step === STALL_ROUTES_STEP &&
        record.endedAt,
    )
    .map((record) => record.seq);
  const last = attempts.length > 0 ? Math.max(...attempts) : -1;
  return [
    ...new Set(
      records
        .filter(
          (record) =>
            record.iteration === iteration &&
            record.step === "park" &&
            record.endedAt &&
            record.slug !== undefined &&
            record.seq > last &&
            state.tasks[record.slug]?.status === "parked" &&
            state.tasks[record.slug]?.supersededBy === undefined,
        )
        .map((record) => record.slug!),
    ),
  ].sort();
}

/** Tasks that could still start or become ready: a concern hold only gates these. */
export function hasBlockableWork(snapshot: State): boolean {
  return Object.values(snapshot.tasks).some(
    (task) => task.status === "pending" || task.status === "ready",
  );
}

/**
 * Open debt awaiting wave-end PM judgement: an ingested debt carries an id
 * whose hold file marks it judged once the PM forwards it; an id-less
 * synthetic debt falls back to one judgement per iteration via stall-routes.
 */
export function debtAwaitsJudgement(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  judged: ReadonlySet<string>,
  iteration: number,
): boolean {
  const stallJudged = records.some(
    (record) =>
      record.iteration === iteration && record.step === STALL_ROUTES_STEP,
  );
  return partitionDebts(records, undefined, tasks).open.some((debt) =>
    debt.id ? !judged.has(debt.id) : !stallJudged,
  );
}

/** Whether wave-end has parked tasks to route or unmarked concerns/debt for blockable work. */
export async function stallStageNeeds(
  runtime: KernelRuntime,
  snapshot: State,
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  iteration: number,
): Promise<{ slugs: string[]; run: boolean }> {
  const slugs = undecidedParked(records, snapshot, iteration);
  if (slugs.length > 0) return { slugs, run: true };
  if (!hasBlockableWork(snapshot)) return { slugs, run: false };
  const judged = new Set(
    (await readHolds(runtime.store)).holds.map((hold) => hold.steer),
  );
  const concerns = await unmarkedConcerns(runtime, records, tasks, judged);
  const run =
    concerns.length > 0 ||
    debtAwaitsJudgement(records, tasks, judged, iteration);
  return { slugs, run };
}
