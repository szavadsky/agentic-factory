import yaml from "yaml";
import { openConcerns, raisedAt } from "../context-pack/misc.js";
import { indexDismissals } from "../concern-dismissal.js";
import { deriveConcerns } from "../concern-dispositions.js";
import type { ForwardedConcern } from "../context-pack/types.js";
import { expireHold, selfHeldSlugs } from "../mailbox.js";
import { partitionDebts, type OpenDebt } from "../derive.js";
import type {
  KernelRuntime,
  SteerRoute,
  StepRecord,
  TaskFile,
} from "../types.js";

type ParsedHold =
  | { status: "missing" }
  | { status: "bad"; message: string }
  | {
      status: "ok";
      name: string;
      slugs: unknown;
      goal: unknown;
      closed: unknown;
      closedSeq: unknown;
    };

async function parseHoldFile(
  runtime: KernelRuntime,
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
  const { slugs, goal, closed, closedSeq } = parsed as {
    slugs?: unknown;
    goal?: unknown;
    closed?: unknown;
    closedSeq?: unknown;
  };
  return { status: "ok", name, slugs, goal, closed, closedSeq };
}

export async function stallHoldProblem(
  runtime: KernelRuntime,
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
  runtime: KernelRuntime,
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
  runtime: KernelRuntime,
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

/**
 * The open concerns the wave-end PM has not marked yet. A hold file named by
 * the concern's id is its mark — the tasks it blocks, or `slugs: []` when it
 * blocks nothing — so a judged concern is never asked again and its place in
 * the pack is unchanged.
 */
export function concernsToJudge(
  records: readonly StepRecord[],
  judged: ReadonlySet<string>,
  tasks?: readonly TaskFile[],
): ForwardedConcern[] {
  const { aliases } = deriveConcerns(records);
  const resolved = new Set(
    [...judged].flatMap((name) => aliases.get(name) ?? [name]),
  );
  return openConcerns(records, tasks).filter(
    (concern) => !resolved.has(concern.id),
  );
}

/**
 * A block a wave-end turn wrote for one open concern is usable: a hold file
 * named by the concern's id, `goal: false`, naming only tasks on disk. A
 * concern with no file was passed on, and `markPassedConcerns` records that.
 */
export async function concernHoldProblem(
  runtime: KernelRuntime,
  concern: ForwardedConcern,
  tasks: readonly TaskFile[],
): Promise<string | undefined> {
  const hold = await parseHoldFile(runtime, concern.id);
  if (hold.status === "missing") return undefined;
  if (hold.status === "bad") {
    return `concern ${concern.id} hold is not valid YAML: ${hold.message}`;
  }
  if (
    !Array.isArray(hold.slugs) ||
    !hold.slugs.every((slug) => typeof slug === "string")
  ) {
    return `concern ${concern.id} hold slugs must be a list of task slugs; a concern that blocks nothing holds nothing with slugs: []`;
  }
  if (hold.goal !== false) {
    return `concern ${concern.id} hold has no goal: false; goal: true stays reserved for stall`;
  }
  if (hold.closed !== undefined) {
    if (typeof hold.closed !== "string" || !hold.closed.trim()) {
      return `concern ${concern.id} hold "closed" must be a non-empty reason`;
    }
    if (hold.slugs.length > 0) {
      return `concern ${concern.id} hold is closed and also blocks tasks; a closed concern blocks nothing, so use slugs: []`;
    }
  }
  if (
    hold.closedSeq !== undefined &&
    (typeof hold.closedSeq !== "number" ||
      !Number.isInteger(hold.closedSeq) ||
      hold.closedSeq < 0)
  ) {
    return `concern ${concern.id} hold "closedSeq" must be a non-negative integer; the kernel stamps it when the turn lands`;
  }
  const known = new Set(tasks.map((task) => task.slug));
  const unknown = hold.slugs.filter(
    (slug): slug is string => typeof slug === "string" && !known.has(slug),
  );
  if (unknown.length > 0) {
    return `concern ${concern.id} hold names unknown task(s): ${unknown.join(", ")}; name only tasks on disk`;
  }
  return undefined;
}

async function markPassedId(runtime: KernelRuntime, id: string): Promise<void> {
  const hold = await parseHoldFile(runtime, id);
  if (hold.status !== "missing") return;
  await runtime.store.mailbox.write(
    "holds",
    `${id}.yaml`,
    "slugs: []\ngoal: false\n",
  );
}

/**
 * Stamps every listed concern's close with the raising record it covers: the
 * close's `closedSeq` is the concern's last raising seq, so an identical later
 * raise reopens. Runs once the turn's marks are accepted, never on a rung the
 * kernel rejects.
 */
export async function stampClosedConcerns(
  runtime: KernelRuntime,
  concerns: readonly ForwardedConcern[],
): Promise<void> {
  const records = await runtime.store.listRecords();
  const seqs = raisedAt(records, indexDismissals(records));
  for (const concern of concerns) {
    const hold = await parseHoldFile(runtime, concern.id);
    if (hold.status !== "ok" || typeof hold.closed !== "string") continue;
    await runtime.store.mailbox.write(
      "holds",
      hold.name,
      yaml.stringify({
        slugs: hold.slugs,
        goal: hold.goal,
        closed: hold.closed,
        closedSeq: seqs.get(concern.id) ?? 0,
      }),
    );
  }
}

/**
 * Records the wave-end pass on every listed concern the PM left unmarked: an
 * empty hold names no task, so the concern travels to the architect unchanged
 * and is never listed for a mark again. A hold the PM wrote is kept as it is.
 */
export async function markPassedConcerns(
  runtime: KernelRuntime,
  concerns: readonly ForwardedConcern[],
): Promise<void> {
  for (const concern of concerns) await markPassedId(runtime, concern.id);
}

/**
 * Open debts the wave-end PM has not judged yet: a hold file named by the
 * debt's id marks a debt the PM already saw and left open for the architect.
 */
export function debtsToJudge(
  records: readonly StepRecord[],
  judged: ReadonlySet<string>,
  tasks?: readonly TaskFile[],
): OpenDebt[] {
  return partitionDebts(records, undefined, tasks).open.filter(
    (debt) => !debt.id || !judged.has(debt.id),
  );
}

/** The debts an open task owns by citation: shown in the brief, never judged. */
export async function ownedDebts(
  runtime: KernelRuntime,
  records?: readonly StepRecord[],
  tasks?: readonly TaskFile[],
): Promise<{ debt: OpenDebt; slug: string }[]> {
  const recs = records ?? (await runtime.store.listRecords());
  const taskFiles = tasks ?? (await runtime.store.listTasks());
  return partitionDebts(recs, undefined, taskFiles).owned;
}

/**
 * Records the wave-end pass on every open debt the PM left unowned and
 * unclosed so subsequent waves do not re-ask the PM about the same debt.
 */
export async function markPassedDebts(
  runtime: KernelRuntime,
  debts: readonly OpenDebt[],
): Promise<void> {
  for (const debt of debts) {
    if (debt.id) await markPassedId(runtime, debt.id);
  }
}

/**
 * The listed concerns no task owns after the turn: a folded or filed concern
 * is handled by its task and stays unmarked, so cancelling that task returns
 * it to the next concerns turn.
 */
export async function stillOpen(
  runtime: KernelRuntime,
  concerns: readonly ForwardedConcern[],
): Promise<ForwardedConcern[]> {
  const open = new Set(
    openConcerns(
      await runtime.store.listRecords(),
      await runtime.store.listTasks(),
    ).map((concern) => concern.id),
  );
  return concerns.filter((concern) => open.has(concern.id));
}

/**
 * The listed debts still open after the turn: a folded or closed debt stays
 * unmarked, so cancelling its owning task returns it to the next PM turn.
 */
export async function stillOpenDebts(
  runtime: KernelRuntime,
  debts: readonly OpenDebt[],
): Promise<OpenDebt[]> {
  const open = new Set(
    partitionDebts(
      await runtime.store.listRecords(),
      undefined,
      await runtime.store.listTasks(),
    )
      .open.map((debt) => debt.id)
      .filter((id): id is string => id !== undefined),
  );
  return debts.filter((debt) => debt.id !== undefined && open.has(debt.id));
}

/**
 * Drops this turn's marks of the listed concerns. A rejected rung's marks are
 * the marks of a decision the kernel did not take, so they must not hold any
 * task: the next rung marks the same concerns again.
 */
export async function expireConcernHolds(
  runtime: KernelRuntime,
  concerns: readonly ForwardedConcern[],
): Promise<void> {
  for (const concern of concerns) {
    await expireHold(runtime.store, concern.id);
  }
}

export async function ensureSteerHold(
  runtime: KernelRuntime,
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
