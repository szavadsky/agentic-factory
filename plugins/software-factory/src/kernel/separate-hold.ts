/**
 * Mode `separate`: an open tester concern holds every non-terminal task that
 * does not fix any holding concern. A task fixing a holding concern is exempt
 * from every separate hold, so independent holds never exclude one another's
 * repairs; unrelated work, including a fix for a concern no hold carries,
 * stays held. The kernel has no paused state, so the pause is one slug
 * hold per concern (`goal: false`, never a goal hold) that is recomputed as
 * tasks arrive, and released on resolution or at the iteration cap. A PM hold
 * close with a reason dismisses the concern, which lifts the hold without a
 * ledger entry. A green goal-head run ends that close: the sync expires the
 * closed hold, so a red after the green reopens the concern and re-holds
 * non-fix work. Expiry keys on a green recorded after the close was written,
 * so a green-then-red pair landing before any sync still ends it, and a green
 * recorded before the close does not.
 *
 * The hold file is owned as `separate-<concern id>`, not by the bare concern
 * id: a file named by the id is the wave-end PM's mark of that concern, and
 * `releaseResolvedConcernHolds` skips the `separate-` prefix while a resolved
 * concern expires only its own hold, so its lifecycle stays with this sync.
 */
import path from "node:path";
import { stat } from "node:fs/promises";
import yaml from "yaml";
import { recordedConcernId } from "../core/concerns.js";
import { makeCause } from "./cause.js";
import {
  concernIdentitiesForRecord,
  deriveConcerns,
} from "./concern-dispositions.js";
import { openConcernIds } from "./context-pack/misc.js";
import { derive } from "./derive.js";
import { isCleanupUnresolved } from "./gate-evidence.js";
import { devCicdGateCatalog } from "./dev-cicd-gates.js";
import { readHoldSafe } from "./gate-identity-ledger-store.js";
import { filterSeparateHoldConcerns } from "./gate-identity-ledger.js";
import { expireHold, type Hold } from "./mailbox.js";
import { SEPARATE_HOLD_PREFIX, YAML_HOLD } from "./mailbox/steer.js";
import { scriptMeta } from "./record.js";
import { latestRecordedMode } from "./slow-fast.js";
import type { SeparateHoldInput } from "./separate-hold-types.js";
import { TESTER_STEP } from "./tester-types.js";
import type {
  KernelRuntime,
  SlowFastMode,
  StepRecord,
  TaskFile,
  TaskStatus,
} from "./types.js";

const DEFAULT_MAX_SEPARATE_ITERATIONS = 3;

/** Record step of the architect concern raised when the cap lifts a hold. */
const CAP_STEP = "separate-cap";

const TERMINAL: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  "merged",
  "finished",
  "parked",
  "cancelled",
]);

/** The concern a kernel hold file's owner name stands for, when it is one. */
export function separateHoldConcern(owner: string): string | undefined {
  return owner.startsWith(SEPARATE_HOLD_PREFIX)
    ? owner.slice(SEPARATE_HOLD_PREFIX.length)
    : undefined;
}

/** Ids of the concerns the tester raised that carry weight (not fyi, not debt), with latest raise seq. */
function testerConcernRaises(
  records: readonly StepRecord[],
): Map<string, number> {
  const raised = new Map<string, number>();
  for (const record of records) {
    if (record.step !== TESTER_STEP) continue;
    for (const concern of record.outcome?.concerns ?? []) {
      if (concern.calibration === "fyi" || concern.kind === "debt") continue;
      for (const id of concernIdentitiesForRecord(record, concern)) {
        raised.set(id, Math.max(raised.get(id) ?? -1, record.seq));
      }
    }
  }
  return raised;
}

/** Tester concerns still open (a closed PM hold retires its concern) and not lifted by the cap. */
function holdingConcernIds(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  holds: readonly Hold[],
  raises: ReadonlyMap<string, number>,
): string[] {
  const capSeqById = new Map<string, number>();
  for (const record of records) {
    if (record.step !== CAP_STEP) continue;
    for (const concern of record.outcome?.concerns ?? []) {
      if (!concern.evidence) continue;
      capSeqById.set(
        concern.evidence,
        Math.max(capSeqById.get(concern.evidence) ?? -1, record.seq),
      );
    }
  }
  const open = openConcernIds(records, tasks, holds);
  return [...raises.entries()]
    .filter(([id, raiseSeq]) => {
      if (!open.has(id)) return false;
      const capSeq = capSeqById.get(id);
      return capSeq === undefined || capSeq < raiseSeq;
    })
    .map(([id]) => id);
}

async function activeHoldingConcernIds(
  runtime: KernelRuntime,
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
): Promise<string[]> {
  const raises = testerConcernRaises(records);
  if (raises.size === 0) return [];
  const holds = await readHoldSafe(runtime.store);
  const candidates = holdingConcernIds(records, tasks, holds, raises);
  if (candidates.length === 0) return [];
  return filterSeparateHoldConcerns(runtime.store, candidates, {
    records,
    tasks,
    holds,
    flows: runtime.configs.process.flows,
    gateCatalog: devCicdGateCatalog(runtime),
  });
}

interface SeparateHoldFile {
  name: string;
  concern: string;
  text: string;
  openedIteration: number | undefined;
}

async function separateHoldFiles(
  runtime: KernelRuntime,
): Promise<SeparateHoldFile[]> {
  const { mailbox } = runtime.store;
  const found: SeparateHoldFile[] = [];
  for (const name of await mailbox.files("holds")) {
    if (name.startsWith(".") || !YAML_HOLD.test(name)) continue;
    const concern = separateHoldConcern(
      path.basename(name, path.extname(name)),
    );
    if (concern === undefined) continue;
    const text = await mailbox.read("holds", name);
    if (text === null) continue;
    const opened = (yaml.parse(text) as { openedIteration?: unknown } | null)
      ?.openedIteration;
    found.push({
      name,
      concern,
      text,
      openedIteration: typeof opened === "number" ? opened : undefined,
    });
  }
  return found;
}

/**
 * Whether a tester launched now would add to concerns the hold is already
 * working on: in mode `separate` any holding concern, in another mode only one
 * whose hold file an earlier launch left in force.
 */
export async function separateHoldOpen(
  runtime: KernelRuntime,
  mode: SlowFastMode,
): Promise<boolean> {
  const holding = await activeHoldingConcernIds(
    runtime,
    await runtime.store.listRecords(),
    await runtime.store.listTasks(),
  );
  if (holding.length === 0) return false;
  if (mode === "separate") return true;
  const held = new Set(
    (await separateHoldFiles(runtime)).map((file) => file.concern),
  );
  return holding.some((id) => held.has(id));
}

/** The cap lifts the hold, so the work resumes and the architect is told why. */
async function liftAtCap(
  runtime: KernelRuntime,
  file: SeparateHoldFile | undefined,
  concernId: string,
  iteration: number,
  max: number,
): Promise<void> {
  if (file)
    await expireHold(runtime.store, `${SEPARATE_HOLD_PREFIX}${concernId}`);
  const concern = {
    kind: "risk" as const,
    calibration: "architect" as const,
    text: `tester concern ${concernId} held non-fix work for ${max} iteration(s) without resolving; the hold is lifted and held work resumes`,
    evidence: concernId,
  };
  await runtime.store.appendRecord(scriptMeta(iteration, CAP_STEP), {
    ok: true,
    cause: makeCause("note", concern.text),
    outcome: {
      status: "done",
      summary: `separate hold on ${concernId} reached its cap`,
      concerns: [concern],
      forward: [],
    },
  });
  // The architect owns this one: an empty mark keeps the concern turn from
  // spending a turn on it, as for an infra escalation.
  await runtime.store.mailbox.write(
    "holds",
    `${recordedConcernId(concern)}.yaml`,
    "slugs: []\ngoal: false\n",
  );
}

/** When a record was recorded, in milliseconds. */
function recordedAtMs(record: StepRecord): number {
  return Date.parse(record.endedAt ?? record.startedAt);
}

/** The hold file a steer name owns, when one exists. */
async function holdFileName(
  runtime: KernelRuntime,
  steer: string,
): Promise<string | undefined> {
  for (const name of await runtime.store.mailbox.files("holds")) {
    if (name.startsWith(".") || !YAML_HOLD.test(name)) continue;
    if (path.basename(name, path.extname(name)) === steer) return name;
  }
  return undefined;
}

/**
 * The close time of a PM hold: its recorded `closedAt`, or the hold file's
 * mtime stamped into `closedAt` at the first sync that sees the close.
 */
async function closeStampMs(
  runtime: KernelRuntime,
  hold: Hold,
): Promise<{ ms: number; stamped: boolean } | undefined> {
  if (typeof hold.closedAt === "string") {
    const ms = Date.parse(hold.closedAt);
    if (!Number.isNaN(ms)) return { ms, stamped: false };
  }
  const name = await holdFileName(runtime, hold.steer);
  if (name === undefined) return undefined;
  const file = path.join(runtime.store.mailbox.holds, name);
  let mtime: Date;
  try {
    mtime = (await stat(file)).mtime;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const text = await runtime.store.mailbox.read("holds", name);
  if (text === null) return undefined;
  const parsed = (yaml.parse(text ?? "") ?? {}) as Record<string, unknown>;
  await runtime.store.mailbox.write(
    "holds",
    name,
    yaml.stringify({
      slugs: parsed.slugs,
      goal: parsed.goal,
      closed: parsed.closed,
      closedSeq: parsed.closedSeq,
      closedAt: mtime.toISOString(),
    }),
  );
  return { ms: mtime.getTime(), stamped: true };
}

/**
 * A green ends a PM close when the green was recorded after the close was
 * written, whatever landed between green and sync: a red after the green may
 * already have reopened the concern, and a green recorded before the close
 * never ends it. The close time is the hold file's mtime, stamped into
 * `closedAt` at the first sync that sees the unstamped close so later
 * launches keep the ordering.
 */
async function expireGreenEndedCloses(
  runtime: KernelRuntime,
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
): Promise<boolean> {
  const holds = (await readHoldSafe(runtime.store)).filter(
    (hold) =>
      hold.closed !== undefined &&
      separateHoldConcern(hold.steer) === undefined,
  );
  if (holds.length === 0) return false;
  const { concerns, aliases } = deriveConcerns(records, { tasks });
  let changed = false;
  for (const hold of holds) {
    let gate: string | undefined;
    for (const id of aliases.get(hold.steer) ?? [hold.steer]) {
      gate = concerns.get(id)?.gate;
      if (gate !== undefined) break;
    }
    if (gate === undefined) continue;
    const stamp = await closeStampMs(runtime, hold);
    if (stamp === undefined) continue;
    if (stamp.stamped) changed = true;
    const green = records.some(
      (record) =>
        record.step === TESTER_STEP &&
        recordedAtMs(record) > stamp.ms &&
        (record.checks ?? []).some(
          (check) =>
            check.name === gate &&
            check.ok &&
            !check.skipped &&
            !isCleanupUnresolved(check),
        ),
    );
    if (!green) continue;
    await expireHold(runtime.store, hold.steer);
    changed = true;
  }
  return changed;
}

/**
 * Brings the `separate` holds in line with the records and task files: one
 * hold per holding tester concern over every non-terminal task not marked as
 * fixing any holding concern, created only in a launch whose mode is
 * `separate`, and removed
 * once the concern resolves, the PM closes it, a green ends the PM close, or
 * the cap lifts it. Returns whether any hold file changed, so the caller
 * re-reads holds.
 */
export async function syncSeparateHolds(
  runtime: KernelRuntime,
  input: SeparateHoldInput,
): Promise<boolean> {
  const { iteration, tasks, records } = input;
  const mode = latestRecordedMode(records);
  const max =
    runtime.configs.run.slowFastGate?.maxSeparateIterations ??
    DEFAULT_MAX_SEPARATE_ITERATIONS;
  let changed = await expireGreenEndedCloses(runtime, records, tasks);
  const holding = await activeHoldingConcernIds(runtime, records, tasks);
  const existing = new Map(
    (await separateHoldFiles(runtime)).map((file) => [file.concern, file]),
  );
  for (const [concern] of existing) {
    if (holding.includes(concern)) continue;
    await expireHold(runtime.store, `${SEPARATE_HOLD_PREFIX}${concern}`);
    changed = true;
  }
  if (holding.length === 0) return changed;
  const holdingSet = new Set(holding);
  const statuses = derive(
    tasks,
    records,
    runtime.configs.process.flows,
    runtime,
  ).tasks;
  for (const concernId of holding) {
    const file = existing.get(concernId);
    if (file === undefined && mode !== "separate") continue;
    const opened = file?.openedIteration ?? iteration;
    if (iteration - opened >= max) {
      await liftAtCap(runtime, file, concernId, iteration, max);
      changed = true;
      continue;
    }
    const slugs = tasks
      .filter((task) => {
        const status = statuses[task.slug]?.status;
        return (
          status !== undefined &&
          !TERMINAL.has(status) &&
          !(task.fixes ?? []).some((id) => holdingSet.has(id))
        );
      })
      .map((task) => task.slug)
      .sort();
    const text = yaml.stringify({
      slugs,
      goal: false,
      openedIteration: opened,
    });
    if (file?.text === text) continue;
    await runtime.store.mailbox.write(
      "holds",
      `${SEPARATE_HOLD_PREFIX}${concernId}.yaml`,
      text,
    );
    changed = true;
  }
  return changed;
}
