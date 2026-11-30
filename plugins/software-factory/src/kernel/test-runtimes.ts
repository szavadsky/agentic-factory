/**
 * Per-test runtime tracking from CTRF gate reports: extracts stored per-test
 * runtimes from gate records, resolves the goal-start and current runs, and
 * computes the comparison the architect's pack and `suite-compact` read.
 * Only goal-start baseline, tester, and merge-check records keep the per-test
 * runtime map; a merge record names the run it reports instead of copying the
 * map.
 */

import type { CheckResult } from "../core/checks/types.js";
import type {
  TestRuntimeComparison,
  TestRuntimeDelta,
  TestRuntimeRun,
} from "./test-runtimes-types.js";
import type { StepRecord } from "./types.js";

export type {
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

/** Whether one gate step keeps its own per-test runtime map. */
export function keepsTestRuntimes(step: string): boolean {
  return RUNTIME_MAP_STEPS.has(step);
}

/** Drops stored per-test runtimes from checks; the same array when none carry a map. */
export function withoutTestRuntimes(checks: CheckResult[]): CheckResult[] {
  let out: CheckResult[] | undefined;
  for (let i = 0; i < checks.length; i += 1) {
    const check = checks[i];
    const details = check?.details;
    if (typeof details !== "object" || details === null) continue;
    if (!("testRuntimes" in details)) continue;
    out ??= [...checks];
    const copy = { ...(details as Record<string, unknown>) };
    delete copy.testRuntimes;
    out[i] = { ...check, details: copy } as CheckResult;
  }
  return out ?? checks;
}

/** Whether one record is a gate-producing script run that ended with checks. */
function hasGateChecks(rec: StepRecord): boolean {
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
  let found = false;
  for (const check of rec.checks ?? []) {
    const runtimes = checkTestRuntimes(check);
    if (!runtimes) continue;
    found = true;
    for (const [name, durationMs] of Object.entries(runtimes)) {
      const key = merged.has(name) ? `${check.name}: ${name}` : name;
      merged.set(key, durationMs);
    }
  }
  if (!found || merged.size === 0) return undefined;
  const tests = Object.fromEntries(
    [...merged.entries()].sort(([a], [b]) => a.localeCompare(b)),
  );
  let totalMs = 0;
  for (const durationMs of merged.values()) totalMs += durationMs;
  return {
    seq: rec.seq,
    iteration: rec.iteration,
    step: rec.step,
    totalMs,
    testCount: merged.size,
    tests,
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
    totalMs: run.totalMs,
    testCount: run.testCount,
    tests: run.tests,
  };
}

/** All ended script gate records carrying their own map or a `testRuntimesFrom` map, in seq order. */
function recordedRuntimeRuns(records: readonly StepRecord[]): TestRuntimeRun[] {
  const sorted = [...records].sort((a, b) => a.seq - b.seq);
  const bySeq = new Map<number, StepRecord>(
    sorted.map((rec): [number, StepRecord] => [rec.seq, rec]),
  );
  const runs: TestRuntimeRun[] = [];
  for (const rec of sorted) {
    const run = recordTestRuntimes(rec) ?? referencedRuntimeRun(rec, bySeq);
    if (run) runs.push(run);
  }
  return runs;
}

/**
 * The goal-start per-test runtimes: the earliest recorded baseline CTRF run,
 * falling back to the earliest recorded CTRF gate run when pre-flight had none.
 */
export function goalStartTestRuntimes(
  records: readonly StepRecord[],
): TestRuntimeRun | undefined {
  const runs = recordedRuntimeRuns(records);
  if (runs.length === 0) return undefined;
  return runs.find((run) => run.step === "baseline") ?? runs[0];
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
 * Builds the goal-start versus current per-test runtime comparison from
 * recorded CTRF runs. Returns undefined when no CTRF runtimes were recorded.
 */
export function testRuntimeComparison(
  records: readonly StepRecord[],
): TestRuntimeComparison | undefined {
  const goalStart = goalStartTestRuntimes(records);
  if (!goalStart) return undefined;
  const current = currentTestRuntimes(records, goalStart.seq) ?? null;
  const rows = current ? buildComparisonRows(goalStart, current) : [];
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
      rows,
    };
  }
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
  };
}
