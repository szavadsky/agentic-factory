/**
 * Plan-bullet baseline storage: the iteration file and the PM session handles
 * that live under the records root, plus the one-time move of handles an older
 * kernel kept inside the baseline file.
 */
import fs from "node:fs";
import path from "node:path";
import { readText, writeTextAtomic } from "../../core/records/io.js";
import type { ArtifactStore } from "../types.js";
import type {
  BulletBaseline,
  PlanSessions,
  StoredBaseline,
} from "./plan-sessions-types.js";

/** The iteration file a derive turn writes its plan texts to. */
export const PLAN_BULLET_FILE = "plan-bullets.json";

/** The records-root directory PM session handles are stored under. */
const PLAN_SESSIONS_DIR = "plan-sessions";

export function parseBaseline(text: string): StoredBaseline {
  const raw: unknown = JSON.parse(text);
  if (
    typeof raw !== "object" ||
    raw === null ||
    !("plans" in raw) ||
    typeof raw.plans !== "object" ||
    raw.plans === null
  ) {
    throw new Error(`${PLAN_BULLET_FILE}: expected an object with plans`);
  }
  return raw as StoredBaseline;
}

/** Iteration directory numbers, newest first. */
export function iterationNumbers(names: readonly string[]): number[] {
  return names
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .sort((a, b) => b - a);
}

/** The records-root path one iteration's PM session handles are stored at. */
function planSessionsFile(store: ArtifactStore, iteration: number): string {
  return path.join(store.recordsDir, PLAN_SESSIONS_DIR, `${iteration}.json`);
}

/** One iteration's PM session handles; null when none were stored. */
export async function readPlanSessions(
  store: ArtifactStore,
  iteration: number,
): Promise<PlanSessions | null> {
  const file = planSessionsFile(store, iteration);
  let text: string;
  try {
    text = await readText(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const raw: unknown = JSON.parse(text);
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`${file}: expected an object with sessions`);
  }
  return raw as PlanSessions;
}

export async function writePlanSessions(
  store: ArtifactStore,
  iteration: number,
  sessions: PlanSessions,
): Promise<void> {
  const file = planSessionsFile(store, iteration);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await writeTextAtomic(file, `${JSON.stringify(sessions, null, 2)}\n`);
}

/** An older baseline's session fields, migrated to the sessions file layout. */
export function legacySessions(baseline: StoredBaseline): PlanSessions | null {
  if (baseline.session === undefined && baseline.sessions === undefined) {
    return null;
  }
  return {
    ...(baseline.session ? { session: baseline.session } : {}),
    ...(baseline.sessions ? { sessions: baseline.sessions } : {}),
  };
}

/** The newest PM session handles, from the sessions file or a legacy baseline. */
export async function latestPlanSessions(
  store: ArtifactStore,
): Promise<PlanSessions | null> {
  const iterations = iterationNumbers(await store.listDir("iterations"));
  for (const iteration of iterations) {
    const sessions = await readPlanSessions(store, iteration);
    if (sessions) return sessions;
  }
  for (const iteration of iterations) {
    const text = await store.iterations.read(iteration, PLAN_BULLET_FILE);
    if (text === null) continue;
    const sessions = legacySessions(parseBaseline(text));
    if (sessions) return sessions;
  }
  return null;
}

/** Stored handles win over a legacy baseline's; a legacy goal session falls back in. */
function mergedLegacySessions(
  baseline: StoredBaseline,
  stored: PlanSessions,
): PlanSessions {
  const sessions: PlanSessions = {
    ...(stored.session ? { session: stored.session } : {}),
    ...(stored.sessions ? { sessions: { ...stored.sessions } } : {}),
  };
  if (sessions.session === undefined && baseline.session !== undefined) {
    sessions.session = baseline.session;
  }
  if (baseline.sessions) {
    sessions.sessions = { ...baseline.sessions, ...(sessions.sessions ?? {}) };
  }
  const goalSession = sessions.sessions?.[""];
  if (sessions.session === undefined && goalSession) {
    sessions.session = goalSession;
  }
  return sessions;
}

/** The iteration baseline with its legacy session fields removed. */
function withoutSessions(baseline: StoredBaseline): BulletBaseline {
  return {
    plans: baseline.plans,
    ...(baseline.texts !== undefined ? { texts: baseline.texts } : {}),
    ...(baseline.milestones !== undefined
      ? { milestones: baseline.milestones }
      : {}),
    ...(baseline.revisions !== undefined
      ? { revisions: baseline.revisions }
      : {}),
  };
}

/** One iteration's handles, moved out of its baseline when it still carries them. */
async function migrateIterationSessions(
  store: ArtifactStore,
  iteration: number,
): Promise<void> {
  const text = await store.iterations.read(iteration, PLAN_BULLET_FILE);
  if (text === null) return;
  const baseline = parseBaseline(text);
  if (baseline.session === undefined && baseline.sessions === undefined) return;
  const stored = (await readPlanSessions(store, iteration)) ?? {};
  await writePlanSessions(
    store,
    iteration,
    mergedLegacySessions(baseline, stored),
  );
  await store.iterations.write(
    iteration,
    PLAN_BULLET_FILE,
    `${JSON.stringify(withoutSessions(baseline), null, 2)}\n`,
  );
}

/**
 * Moves any session handles still stored in older baselines into this
 * iteration's sessions file. Stored handles win; the baseline is rewritten
 * without them, so a later run is a no-op.
 */
export async function migratePlanBulletSessions(
  store: ArtifactStore,
): Promise<void> {
  for (const iteration of iterationNumbers(await store.listDir("iterations"))) {
    await migrateIterationSessions(store, iteration);
  }
}
