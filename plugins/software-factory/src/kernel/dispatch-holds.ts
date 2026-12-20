/**
 * The holds a dispatch wave sees: which pending steers still gate a task or
 * the goal, the boundary cause a remaining hold names, and the parks no stall
 * turn has decided yet.
 */
import { makeCause } from "./cause.js";
import { deriveConcerns } from "./concern-dispositions.js";
import type { ActiveHolds } from "./dispatch-types.js";
import { type Hold, readHolds } from "./mailbox.js";
import { debtsToJudge } from "./pm/holds.js";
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
 * moves it to processed), a concern's hold while the concern is open or, for
 * a gating goal hold, while it has no recorded resolution. This also keeps a
 * hold file from surviving into later iterations.
 *
 * A pending steer's `goal` hold drains the whole iteration. A concern's
 * `goal` hold gates only the development lane: it never becomes a steer
 * drain and is tracked in `gates`. `gateConcerns` carries the unresolved
 * concern ids (including owned ones) and `cicdGates` the unresolved gating
 * CI/CD escalations.
 *
 * The value is the owner as the boundary cause names it, so a concern hold
 * reads as a concern and not as a steer id.
 */
function holdStanding(
  hold: Hold,
  pending: ReadonlySet<string>,
  openConcerns: ReadonlySet<string>,
  gateConcerns: ReadonlySet<string>,
): { steer: boolean; concern: string; gate: boolean } | undefined {
  const steer = pending.has(hold.steer);
  const concern = separateHoldConcern(hold.steer) ?? hold.steer;
  const gate =
    !steer &&
    hold.goal === true &&
    hold.closed === undefined &&
    gateConcerns.has(concern);
  if (!steer && !openConcerns.has(concern) && !gate) return undefined;
  return { steer, concern, gate };
}

export function activeHolds(
  holds: Hold[],
  pending: ReadonlySet<string>,
  openConcerns: ReadonlySet<string>,
  gateConcerns: ReadonlySet<string> = openConcerns,
  cicdGates: ReadonlySet<string> = new Set(),
): ActiveHolds {
  const slugs = new Map<string, string>();
  const gates = new Set<string>();
  let goal: string | undefined;
  for (const hold of holds) {
    const standing = holdStanding(hold, pending, openConcerns, gateConcerns);
    if (standing === undefined) continue;
    const { steer, concern, gate } = standing;
    const owner = steer ? hold.steer : `concern ${concern}`;
    if (steer && hold.goal && goal === undefined) goal = hold.steer;
    if (gate) gates.add(concern);
    for (const slug of hold.slugs) {
      if (!slugs.has(slug)) slugs.set(slug, owner);
    }
  }
  for (const id of cicdGates) {
    if (gateConcerns.has(id)) gates.add(id);
  }
  return { slugs, goal, gates };
}

/** The goal drain a gating CI/CD concern leaves at wave end. */
export function gatingCicdDrainCause(hold: ActiveHolds): Cause {
  const gateCause = devGateCause(hold);
  return makeCause(
    "boundary",
    gateCause !== undefined
      ? `gating CI/CD concern drains to the boundary: ${gateCause.detail}`
      : "gating CI/CD concern drains to the boundary",
  );
}

/** Names the concerns whose goal holds gate the development lane. */
export function devGateCause(hold: ActiveHolds): Cause | undefined {
  if (hold.gates.size === 0) return undefined;
  return makeCause(
    "steer",
    [...hold.gates]
      .sort()
      .map((id) => `concern ${id} gates development`)
      .join("; "),
  );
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
 * Parked slugs that no stall turn has answered yet: a seen
 * batch is not an answered one — a failed ladder attempt, a concerns-only
 * turn, and a batch that routed other slugs answer nothing. Only an accepted
 * stall-routes record after a slug's latest park that names the slug in
 * `outcome.stallRoutes` owns its decision. A slug that parks again after an
 * amended rerun is a new park and gets its own decision;
 * `limits.parkAmends` bounds how many of those decisions may amend it. A
 * retired park is history: the continuation that landed its kept work settles
 * it, so no turn is offered.
 */
function stallRouteSlugs(record: StepRecord): string[] {
  return (record.outcome?.stallRoutes ?? [])
    .map((entry) => entry.slug)
    .filter((slug) => slug.length > 0);
}

/**
 * Live parks no accepted stall-routes record has answered, across iterations,
 * mapped to each slug's latest park seq.
 */
function undecidedParkSeqs(
  records: readonly StepRecord[],
  state: State,
): Map<string, number> {
  const parks = new Map<string, number>();
  for (const record of records) {
    if (
      record.step === "park" &&
      record.endedAt &&
      record.slug !== undefined &&
      state.tasks[record.slug]?.status === "parked" &&
      state.tasks[record.slug]?.supersededBy === undefined
    ) {
      parks.set(
        record.slug,
        Math.max(parks.get(record.slug) ?? -1, record.seq),
      );
    }
  }
  const answered = new Map<string, number>();
  for (const record of records) {
    if (
      record.step === STALL_ROUTES_STEP &&
      record.endedAt &&
      record.ok !== false
    ) {
      for (const slug of stallRouteSlugs(record)) {
        answered.set(slug, Math.max(answered.get(slug) ?? -1, record.seq));
      }
    }
  }
  const undecided = new Map<string, number>();
  for (const [slug, parkSeq] of parks) {
    if ((answered.get(slug) ?? -1) <= parkSeq) {
      undecided.set(slug, parkSeq);
    }
  }
  return undecided;
}

export function undecidedParked(
  records: readonly StepRecord[],
  state: State,
): string[] {
  return [...undecidedParkSeqs(records, state).keys()].sort();
}

/** The newest failed stall attempt's seq this iteration; 0 when none. A failed attempt is recorded so dispatch does not retry it until a concern is raised again after it. */
export function failedStallSeq(
  records: readonly StepRecord[],
  iteration: number,
): number {
  let seq = 0;
  for (const record of records) {
    if (
      record.iteration === iteration &&
      record.step === STALL_ROUTES_STEP &&
      record.ok === false
    ) {
      seq = Math.max(seq, record.seq);
    }
  }
  return seq;
}

/** The blocking failed stall seq this iteration: 0 when none or when the newest failure is at or before the launch watermark (pre-launch; resume re-enters the same iteration), else the failure seq. Applies to both stall branches in `stallStageNeeds`. */
export function blockingStallSeq(
  records: readonly StepRecord[],
  iteration: number,
  launchSeqAfter?: number,
): number {
  const failure = failedStallSeq(records, iteration);
  return launchSeqAfter !== undefined && failure <= launchSeqAfter
    ? 0
    : failure;
}

/** Whether wave-end has parked tasks to route or unmarked concerns/debt waiting. Wave end is reached only when nothing runs and admission started nothing, so dispatch cannot fill capacity (exhaustion included) and unmarked concerns/debt reach the PM here, subject to the failed-batch guard below; the debounced trigger judges earlier mid-iteration under the same capacity rule. `launchSeqAfter` is the launch-start record watermark: a failed stall attempt at or before it predates this launch (resume re-enters the same iteration), so it does not suppress this launch's retry; failures after it keep the same-iteration guard. */
export async function stallStageNeeds(
  runtime: KernelRuntime,
  snapshot: State,
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  iteration: number,
  launchSeqAfter?: number,
): Promise<{ slugs: string[]; run: boolean }> {
  const failure = blockingStallSeq(records, iteration, launchSeqAfter);
  const parkSeqs = undecidedParkSeqs(records, snapshot);
  const slugs = [...parkSeqs.keys()].sort();
  if (slugs.length > 0) {
    const run =
      failure === 0 || [...parkSeqs.values()].some((seq) => seq > failure);
    return { slugs, run };
  }
  const { holds } = await readHolds(runtime.store);
  const judged = new Set(holds.map((hold) => hold.steer));
  const concerns = await unmarkedConcerns(runtime, records, tasks, judged);
  const debts = debtsToJudge(records, judged, tasks);
  if (concerns.length === 0 && debts.length === 0) {
    return { slugs, run: false };
  }
  if (failure > 0) {
    const derived = deriveConcerns(records, { tasks, holds }).concerns;
    const raisedAfter =
      concerns.some((c) => (derived.get(c.id)?.lastSeq ?? 0) > failure) ||
      debts.some(
        (d) => (d.id ? (derived.get(d.id)?.lastSeq ?? 0) : d.seq) > failure,
      );
    if (!raisedAfter) return { slugs, run: false };
  }
  return { slugs, run: true };
}
