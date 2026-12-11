/**
 * Per-test runtime tracking from CTRF gate reports: extracts stored per-test
 * runtimes from gate records, resolves the goal-start and current runs, and
 * computes the comparison the architect's pack and `suite-compact` read.
 * Only goal-start baseline, tester, and merge-check records keep the per-test
 * runtime map; a merge record names the run it reports instead of copying the
 * map.
 */

import type { CheckResult } from "../core/checks/types.js";
import { isTestRunConditions } from "./run-conditions.js";
import type { TestRunConditions } from "./run-conditions-types.js";
import { GATE_WALL_MS_DETAIL, SUITE_BUDGET_MS } from "./test-runtimes-types.js";
import type {
  SuiteWall,
  TestRuntimeComparison,
  TestRuntimeDelta,
  TestRuntimeRun,
} from "./test-runtimes-types.js";
import type { StepRecord } from "./types.js";
import { wallMsOf } from "./metrics/record.js";
import { recordDirName } from "./store/folder-records.js";
import { foldFirstBySeq } from "./store/record-identity.js";

export type {
  SuiteWall,
  TestRuntimeComparison,
  TestRuntimeRun,
} from "./test-runtimes-types.js";

/** Gate-producing steps; flake and infra placeholders never represent a run. */
const GATE_STEPS = new Set([
  "baseline",
  "checks",
  "merge-checks",
  "goal-head",
  "merge",
  "tester",
]);

/** Integration-tree gate steps preferred for the current-run comparison. */
const HEAD_GATE_STEPS = new Set([
  "baseline",
  "merge-checks",
  "goal-head",
  "merge",
]);

/** Gate steps that keep their own per-test runtime map. */
const RUNTIME_MAP_STEPS = new Set(["baseline", "merge-checks", "tester"]);

/** Reads validated per-test runtimes stored on one check's details, if present. */
export function checkTestRuntimes(
  check: CheckResult,
): Record<string, number> | undefined {
  const details = check.details;
  if (typeof details !== "object" || details === null) return undefined;
  const raw = (details as { testRuntimes?: unknown }).testRuntimes;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Reads the conditions stored beside one check's runtime map, if present. */
function checkTestRunConditions(
  check: CheckResult,
): TestRunConditions | undefined {
  const details = check.details;
  if (typeof details !== "object" || details === null) return undefined;
  const raw = (details as { testRunConditions?: unknown }).testRunConditions;
  return isTestRunConditions(raw) ? raw : undefined;
}

/** Reads one gate command's own recorded wall from the check details, if present. */
export function checkGateWallMs(check: CheckResult): number | undefined {
  const details = check.details;
  if (typeof details !== "object" || details === null) return undefined;
  const raw = (details as Record<string, unknown>)[GATE_WALL_MS_DETAIL];
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0
    ? raw
    : undefined;
}

/** The named suite one check's recorded run conditions name, if any. */
function checkSuite(check: CheckResult): string | null {
  return checkTestRunConditions(check)?.suite ?? null;
}

/** Conditions a run recorded nothing about; legacy maps compare as unknown. */
const UNKNOWN_CONDITIONS: TestRunConditions = {
  cache: "unknown",
  workers: null,
  fileCount: 0,
  suite: null,
};

function sameConditions(a: TestRunConditions, b: TestRunConditions): boolean {
  return (
    a.cache === b.cache &&
    a.workers === b.workers &&
    a.fileCount === b.fileCount &&
    a.suite === b.suite
  );
}

/**
 * The conditions of one record's merged map: the shared conditions when every
 * check agrees, an all-unknown map when they do not, so a mixed record never
 * matches a single run.
 */
function mergedConditions(
  collected: readonly TestRunConditions[],
): TestRunConditions {
  const first = collected[0];
  if (
    first &&
    collected.every((conditions) => sameConditions(conditions, first))
  ) {
    return first;
  }
  return UNKNOWN_CONDITIONS;
}

/** Whether one gate step keeps its own per-test runtime map. */
export function keepsTestRuntimes(step: string): boolean {
  return RUNTIME_MAP_STEPS.has(step);
}

/**
 * Drops stored per-test runtimes and the conditions that describe them from
 * checks; the same array when none carry a map.
 */
export function withoutTestRuntimes(checks: CheckResult[]): CheckResult[] {
  let out: CheckResult[] | undefined;
  for (let i = 0; i < checks.length; i += 1) {
    const check = checks[i];
    const details = check?.details;
    if (typeof details !== "object" || details === null) continue;
    if (!("testRuntimes" in details) && !("testRunConditions" in details)) {
      continue;
    }
    out ??= [...checks];
    const copy = { ...(details as Record<string, unknown>) };
    delete copy.testRuntimes;
    delete copy.testRunConditions;
    out[i] = { ...check, details: copy } as CheckResult;
  }
  return out ?? checks;
}

/** Whether one record is a gate-producing script run that ended with checks. */
export function hasGateChecks(rec: StepRecord): boolean {
  return (
    rec.actor === "script" &&
    rec.endedAt !== undefined &&
    GATE_STEPS.has(rec.step) &&
    !!rec.checks &&
    rec.checks.length > 0
  );
}

/** Merges per-test runtimes across one gate record's checks. */
export function recordTestRuntimes(
  rec: StepRecord,
): TestRuntimeRun | undefined {
  if (!hasGateChecks(rec)) return undefined;
  const merged = new Map<string, number>();
  const collected: TestRunConditions[] = [];
  for (const check of rec.checks ?? []) {
    const runtimes = checkTestRuntimes(check);
    if (!runtimes) continue;
    collected.push(checkTestRunConditions(check) ?? UNKNOWN_CONDITIONS);
    for (const [name, durationMs] of Object.entries(runtimes)) {
      const key = merged.has(name) ? `${check.name}: ${name}` : name;
      merged.set(key, durationMs);
    }
  }
  if (merged.size === 0) return undefined;
  const tests = Object.fromEntries(
    [...merged.entries()].sort(([a], [b]) => a.localeCompare(b)),
  );
  let totalMs = 0;
  for (const durationMs of merged.values()) totalMs += durationMs;
  return {
    seq: rec.seq,
    iteration: rec.iteration,
    step: rec.step,
    record: recordDirName(rec.seq, rec),
    totalMs,
    testCount: merged.size,
    tests,
    conditions: mergedConditions(collected),
  };
}

/**
 * Resolves one hop through a gate record's own map when `rec` references it via
 * `testRuntimesFrom`, presented under the referencing record's identity.
 */
function referencedRuntimeRun(
  rec: StepRecord,
  bySeq: ReadonlyMap<number, StepRecord>,
): TestRuntimeRun | undefined {
  if (
    rec.actor !== "script" ||
    rec.endedAt === undefined ||
    !GATE_STEPS.has(rec.step)
  ) {
    return undefined;
  }
  const from = rec.testRuntimesFrom;
  if (typeof from !== "number") return undefined;
  const source = bySeq.get(from);
  if (!source) return undefined;
  const run = recordTestRuntimes(source);
  if (!run) return undefined;
  return {
    seq: rec.seq,
    iteration: rec.iteration,
    step: rec.step,
    record: recordDirName(rec.seq, rec),
    totalMs: run.totalMs,
    testCount: run.testCount,
    tests: run.tests,
    conditions: run.conditions,
  };
}

/**
 * All ended script gate records carrying their own map or a `testRuntimesFrom` map, in seq order.
 * The shared fold resolves a duplicate seq to the first record; `bySeq` stays as the domain map,
 * fed by that fold, so a `testRuntimesFrom` reference never reads the second twin.
 */
function recordedRuntimeRuns(records: readonly StepRecord[]): TestRuntimeRun[] {
  const folded = foldFirstBySeq([...records].sort((a, b) => a.seq - b.seq));
  const bySeq = new Map<number, StepRecord>(
    folded.map((rec): [number, StepRecord] => [rec.seq, rec]),
  );
  const runs: TestRuntimeRun[] = [];
  for (const rec of folded) {
    const run = recordTestRuntimes(rec) ?? referencedRuntimeRun(rec, bySeq);
    if (run) runs.push(run);
  }
  return runs;
}

/**
 * The goal-start per-test runtimes: the earliest recorded baseline run,
 * replaced by a later real baseline when that first one is a cache replay, and
 * falling back to the earliest recorded gate run when pre-flight had none. A
 * replay cannot anchor a timing comparison, but returning it lets the pack say
 * why no comparison exists instead of hiding a recorded run.
 */
export function goalStartTestRuntimes(
  records: readonly StepRecord[],
): TestRuntimeRun | undefined {
  const runs = recordedRuntimeRuns(records);
  if (runs.length === 0) return undefined;
  const baselines = runs.filter((run) => run.step === "baseline");
  const start = baselines[0] ?? runs[0];
  if (start?.conditions.cache !== "hit") return start;
  return baselines.find((run) => run.conditions.cache !== "hit") ?? start;
}

/** Merges the tester run's map over the head run's map, sorted by test name. */
function joinTesterRun(
  headRun: TestRuntimeRun,
  testerRun: TestRuntimeRun | undefined,
): TestRuntimeRun {
  if (!testerRun) return headRun;
  const tests = Object.fromEntries(
    Object.entries({ ...headRun.tests, ...testerRun.tests }).sort(([a], [b]) =>
      a.localeCompare(b),
    ),
  );
  let totalMs = 0;
  for (const durationMs of Object.values(tests)) totalMs += durationMs;
  return {
    ...headRun,
    totalMs,
    testCount: Object.keys(tests).length,
    tests,
    joinedRecord: testerRun.record,
  };
}

/**
 * The current per-test runtimes strictly after `goalStartSeq`: joins the
 * latest tester run into the latest integration-tree gate run, falling back to
 * the latest gate run.
 */
function currentTestRuntimes(
  records: readonly StepRecord[],
  goalStartSeq: number,
): TestRuntimeRun | undefined {
  const after = recordedRuntimeRuns(records).filter(
    (run) => run.seq > goalStartSeq,
  );
  if (after.length === 0) return undefined;
  const reversed = [...after].reverse();
  const headRun =
    reversed.find((run) => HEAD_GATE_STEPS.has(run.step)) ?? after.at(-1);
  if (!headRun) return undefined;
  const testerRun = reversed.find((run) => run.step === "tester");
  return joinTesterRun(headRun, testerRun);
}

function buildComparisonRows(
  goalStart: TestRuntimeRun,
  current: TestRuntimeRun,
): TestRuntimeDelta[] {
  const names = new Set([
    ...Object.keys(goalStart.tests),
    ...Object.keys(current.tests),
  ]);
  const rows: TestRuntimeDelta[] = [];
  for (const name of names) {
    const goalStartMs =
      name in goalStart.tests ? (goalStart.tests[name] ?? null) : null;
    const currentMs =
      name in current.tests ? (current.tests[name] ?? null) : null;
    const deltaMs =
      goalStartMs !== null && currentMs !== null
        ? currentMs - goalStartMs
        : null;
    rows.push({ name, goalStartMs, currentMs, deltaMs });
  }
  return rows.sort(
    (a, b) =>
      (b.currentMs ?? -1) - (a.currentMs ?? -1) ||
      (b.goalStartMs ?? -1) - (a.goalStartMs ?? -1) ||
      a.name.localeCompare(b.name),
  );
}

/** Totals for shared and one-side-only tests across the comparison rows. */
interface SharedTotals {
  sharedTestCount: number;
  sharedGoalStartMs: number;
  sharedCurrentMs: number;
  onlyGoalStartCount: number;
  onlyCurrentCount: number;
}

function sharedTotals(rows: readonly TestRuntimeDelta[]): SharedTotals {
  let sharedTestCount = 0;
  let sharedGoalStartMs = 0;
  let sharedCurrentMs = 0;
  let onlyGoalStartCount = 0;
  let onlyCurrentCount = 0;
  for (const row of rows) {
    if (row.goalStartMs !== null && row.currentMs !== null) {
      sharedTestCount += 1;
      sharedGoalStartMs += row.goalStartMs;
      sharedCurrentMs += row.currentMs;
    } else if (row.goalStartMs !== null) {
      onlyGoalStartCount += 1;
    } else if (row.currentMs !== null) {
      onlyCurrentCount += 1;
    }
  }
  return {
    sharedTestCount,
    sharedGoalStartMs,
    sharedCurrentMs,
    onlyGoalStartCount,
    onlyCurrentCount,
  };
}

/**
 * Last recorded gate wall per named suite across gate records, sorted by
 * suite. A per-check gate wall wins; a lone check without one falls back to
 * its record wall, except on a reused record whose wall is zero. A wall
 * shared by several checks cannot be attributed and is skipped.
 */
export function suiteWalls(records: readonly StepRecord[]): SuiteWall[] {
  const walls = new Map<string, SuiteWall>();
  const folded = foldFirstBySeq([...records].sort((a, b) => a.seq - b.seq));
  for (const rec of folded) {
    if (
      rec.actor !== "script" ||
      rec.endedAt === undefined ||
      !GATE_STEPS.has(rec.step)
    )
      continue;
    const checks = rec.checks ?? [];
    if (checks.length === 0) continue;
    for (const check of checks) {
      const suite = checkSuite(check);
      if (suite === null) continue;
      let wallMs = checkGateWallMs(check);
      if (
        wallMs === undefined &&
        checks.length === 1 &&
        rec.reusedFrom === undefined
      )
        wallMs = wallMsOf(rec);
      if (wallMs === undefined) continue;
      walls.set(suite, {
        suite,
        wallMs,
        overBudget: wallMs > SUITE_BUDGET_MS,
        seq: rec.seq,
      });
    }
  }
  return [...walls.values()].sort((a, b) => a.suite.localeCompare(b.suite));
}

/**
 * Builds the goal-start versus current per-test runtime comparison from
 * recorded CTRF runs. Returns undefined when no CTRF runtimes were recorded.
 */
export function testRuntimeComparison(
  records: readonly StepRecord[],
): TestRuntimeComparison | undefined {
  const goalStart = goalStartTestRuntimes(records);
  if (!goalStart) return undefined;
  const walls = suiteWalls(records);
  const current = currentTestRuntimes(records, goalStart.seq) ?? null;
  if (!current) {
    return {
      goalStart,
      current: null,
      sharedTestCount: 0,
      sharedGoalStartMs: 0,
      sharedCurrentMs: 0,
      onlyGoalStartCount: goalStart.testCount,
      onlyCurrentCount: 0,
      deltaMs: null,
      deltaPct: null,
      rows: [],
      suiteWalls: walls,
    };
  }
  if (goalStart.conditions.cache === "hit") {
    return {
      goalStart,
      current,
      noComparison: {
        reason: "goal-start-cache-hit",
        goalStart: goalStart.conditions,
        current: current.conditions,
      },
      sharedTestCount: 0,
      sharedGoalStartMs: 0,
      sharedCurrentMs: 0,
      onlyGoalStartCount: 0,
      onlyCurrentCount: 0,
      deltaMs: null,
      deltaPct: null,
      rows: [],
      suiteWalls: walls,
    };
  }
  if (!sameConditions(goalStart.conditions, current.conditions)) {
    return {
      goalStart,
      current,
      noComparison: {
        reason: "conditions-differ",
        goalStart: goalStart.conditions,
        current: current.conditions,
      },
      sharedTestCount: 0,
      sharedGoalStartMs: 0,
      sharedCurrentMs: 0,
      onlyGoalStartCount: 0,
      onlyCurrentCount: 0,
      deltaMs: null,
      deltaPct: null,
      rows: [],
      suiteWalls: walls,
    };
  }
  const rows = buildComparisonRows(goalStart, current);
  const totals = sharedTotals(rows);
  const deltaMs = totals.sharedCurrentMs - totals.sharedGoalStartMs;
  const deltaPct =
    totals.sharedGoalStartMs > 0
      ? (deltaMs / totals.sharedGoalStartMs) * 100
      : null;
  return {
    goalStart,
    current,
    ...totals,
    deltaMs,
    deltaPct,
    rows,
    suiteWalls: walls,
  };
}
