/** The test-runtimes pack section: its formatters and one appender. */

import { formatHostSlowdown } from "../gate-timing.js";
import type { TestRunConditions } from "../run-conditions-types.js";
import { SUITE_BUDGET_MS } from "../test-runtimes-types.js";
import type {
  SuiteWall,
  TestRuntimeNoComparison,
  TestRuntimeRun,
} from "../test-runtimes-types.js";
import { SECTION_HEADINGS } from "./append.js";
import type { ContextPackInput } from "./types.js";

const TEST_RUNTIME_ROW_CAP = 20;

export function formatDurationMs(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`;
}

export function formatDeltaMs(deltaMs: number): string {
  if (deltaMs > 0) return `+${formatDurationMs(deltaMs)}`;
  if (deltaMs < 0) return `-${formatDurationMs(-deltaMs)}`;
  return "0ms";
}

export function pluralTests(count: number): string {
  return `${count} ${count === 1 ? "test" : "tests"}`;
}

export function pluralSharedTests(count: number): string {
  return `${count} ${count === 1 ? "shared test" : "shared tests"}`;
}

/** One line naming the conditions a recorded runtime map was produced under. */
function formatRunConditions(conditions: TestRunConditions): string {
  const workers =
    conditions.workers === null
      ? "workers unknown"
      : `${conditions.workers} workers`;
  const suite =
    conditions.suite === null ? "no suite" : `suite ${conditions.suite}`;
  return `${suite}, ${workers}, ${conditions.fileCount} files, cache ${conditions.cache}`;
}

export function suiteWallTimingText(wall: SuiteWall): string {
  return `${formatDurationMs(wall.wallMs)} run, ${formatDurationMs(wall.waitMs)} wait, host ${formatHostSlowdown(wall.hostSlowdown)}`;
}

/** Last recorded gate wall per suite, over-budget suites marked for the architect. */
function appendSuiteWalls(lines: string[], walls: readonly SuiteWall[]): void {
  if (walls.length === 0) return;
  const budget = `${SUITE_BUDGET_MS / 1000}s`;
  const parts = walls.map(
    (wall) =>
      `${wall.suite} ${suiteWallTimingText(wall)}${wall.overBudget ? " (over budget)" : ""}`,
  );
  lines.push(`- suite walls (budget ${budget}): ${parts.join(", ")}`);
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

/** The two runs and why they are not compared. */
function appendIncomparableRuntimes(
  lines: string[],
  goalStart: TestRuntimeRun,
  current: TestRuntimeRun,
  noComparison: TestRuntimeNoComparison,
): void {
  const why =
    noComparison.reason === "goal-start-cache-hit"
      ? "goal-start is a cache hit, not a real run"
      : "the runs' conditions differ";
  lines.push(
    `- goal-start: ${formatDurationMs(goalStart.totalMs)} across ${pluralTests(goalStart.testCount)} (${goalStart.step})`,
    `- current: ${formatDurationMs(current.totalMs)} across ${pluralTests(current.testCount)} (${current.step})`,
    `- no comparison: ${why} (goal-start ${formatRunConditions(noComparison.goalStart)}; current ${formatRunConditions(noComparison.current)})`,
  );
}

/** The records holding the compared runs' full per-test lists; a joined tester run holds part. */
function fullListRecords(
  goalStart: TestRuntimeRun,
  current: TestRuntimeRun,
): string {
  const records = [goalStart.record, current.record];
  if (current.joinedRecord) records.push(current.joinedRecord);
  return records.join(" and ");
}

export function appendTestRuntimes(
  lines: string[],
  input: ContextPackInput,
): void {
  const comparison = input.testRuntimes;
  if (!comparison) return;
  lines.push("", SECTION_HEADINGS.testRuntimes);
  const { goalStart, current, noComparison, deltaMs, deltaPct, rows } =
    comparison;
  if (!current) {
    lines.push(
      `- goal-start: ${formatDurationMs(goalStart.totalMs)} across ${pluralTests(goalStart.testCount)} (${goalStart.step})`,
      "- current: not recorded",
    );
    appendSuiteWalls(lines, comparison.suiteWalls);
    return;
  }
  if (noComparison) {
    appendIncomparableRuntimes(lines, goalStart, current, noComparison);
    appendSuiteWalls(lines, comparison.suiteWalls);
    return;
  }
  const pct =
    deltaPct === null
      ? ""
      : `, ${deltaPct >= 0 ? "+" : ""}${deltaPct.toFixed(1)}%`;
  lines.push(
    `- total: ${formatDurationMs(comparison.sharedCurrentMs)} across ${pluralSharedTests(comparison.sharedTestCount)} vs goal-start ${formatDurationMs(comparison.sharedGoalStartMs)} (${formatDeltaMs(deltaMs ?? 0)}${pct}); ${comparison.onlyGoalStartCount} only at goal start, ${comparison.onlyCurrentCount} only now`,
    `- conditions: ${formatRunConditions(goalStart.conditions)}`,
    "| test | current | goal-start | delta |",
    "|---|---|---|---|",
  );
  for (const row of rows.slice(0, TEST_RUNTIME_ROW_CAP)) {
    const cur = row.currentMs !== null ? formatDurationMs(row.currentMs) : "-";
    const base =
      row.goalStartMs !== null ? formatDurationMs(row.goalStartMs) : "-";
    const delta =
      row.currentMs === null
        ? "removed"
        : row.goalStartMs === null
          ? "new"
          : formatDeltaMs(row.deltaMs ?? 0);
    lines.push(
      `| ${escapeTableCell(row.name)} | ${cur} | ${base} | ${delta} |`,
    );
  }
  if (rows.length > TEST_RUNTIME_ROW_CAP) {
    lines.push(
      `- ... +${rows.length - TEST_RUNTIME_ROW_CAP} more tests (full list in records ${fullListRecords(goalStart, current)})`,
    );
  }
  appendSuiteWalls(lines, comparison.suiteWalls);
}
