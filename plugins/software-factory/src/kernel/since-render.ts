/**
 * The `factory since` human render: one line per row. The derivation lives in
 * `since.ts`; this module only formats the report it returns.
 */

import { oneLine } from "../core/text.js";
import { formatCause } from "./cause.js";
import { pad } from "./since.js";
import type {
  SinceBaseAdvance,
  SinceConcern,
  SinceDebtRecord,
  SinceFailedThenGreen,
  SinceImplementRound,
  SinceLanding,
  SinceLandings,
  SinceQaRelaunch,
  SinceReport,
  SinceTaskTouched,
} from "./since-types.js";

/** The first line, single-spaced, capped for one-line rows. */
function clip(text: string, max: number): string {
  const line = oneLine(text.split("\n")[0] ?? "");
  return line.length > max ? `${line.slice(0, max - 3)}...` : line;
}

function landingLine(row: SinceLanding): string {
  const at = `${pad(row.record.seq)} ${row.slug}`;
  switch (row.step) {
    case "merge":
      if (row.ok === false) {
        const cause =
          row.cause !== undefined ? ` ${formatCause(row.cause)}` : "";
        return `${at} FAILED${cause}`;
      }
      return `${at} ok${row.commit !== undefined ? ` ${row.commit.slice(0, 7)}` : ""}`;
    case "park":
      return `${at} cause=${row.cause !== undefined ? formatCause(row.cause) : "none"}`;
    default:
      return at;
  }
}

/** One window header line, or the empty-window line. */
function renderHeader(report: SinceReport): string {
  if (report.window.count === 0)
    return `goal ${report.goal} since ${report.since}: no records`;
  return `goal ${report.goal} since ${report.since}: ${report.window.count} record(s), ${pad(report.window.from)}..${pad(report.window.to)}`;
}

/** One row per task first touched inside the window. */
function renderTasks(tasks: readonly SinceTaskTouched[]): string[] {
  const lines = [`tasks first touched (${tasks.length}):`];
  if (tasks.length === 0) return [...lines, "  (none)"];
  for (const task of tasks) {
    const title = task.title === task.slug ? "" : ` — ${task.title}`;
    lines.push(
      `  ${task.slug}${title} [first ${pad(task.first.seq)} ${task.first.step}] state=${task.state}`,
    );
  }
  return lines;
}

/** One row per concern raised inside the window. */
function renderConcerns(concerns: readonly SinceConcern[]): string[] {
  const lines = [`concerns raised (${concerns.length}):`];
  if (concerns.length === 0) return [...lines, "  (none)"];
  for (const concern of concerns) {
    const where =
      concern.slug !== undefined
        ? `${concern.slug}/${concern.step}`
        : concern.step;
    lines.push(
      `  ${pad(concern.record.seq)} ${concern.kind}/${concern.calibration} ${where}: ${clip(concern.text, 200)}`,
    );
  }
  return lines;
}

/** One row per debt step inside the window. */
function renderDebt(debts: readonly SinceDebtRecord[]): string[] {
  const lines = [`debt recorded (${debts.length}):`];
  if (debts.length === 0) return [...lines, "  (none)"];
  for (const debt of debts) {
    lines.push(
      `  ${pad(debt.record.seq)} ${debt.slug}: ${debt.debts} debt(s) — ${clip(debt.summary, 160)}`,
    );
  }
  return lines;
}

/** One row per r2+ implement round inside the window. */
function renderImplementRounds(
  rounds: readonly SinceImplementRound[],
): string[] {
  const lines = [`  implement rounds r2+ (${rounds.length}):`];
  if (rounds.length === 0) return [...lines, "    (none)"];
  for (const round of rounds) {
    lines.push(
      `    ${pad(round.record.seq)} ${round.slug} r${round.round}: ${round.cause}`,
    );
  }
  return lines;
}

/** One row per QA turn with findings inside the window. */
function renderQaRelaunches(relaunches: readonly SinceQaRelaunch[]): string[] {
  const lines = [`  qa findings (${relaunches.length}):`];
  if (relaunches.length === 0) return [...lines, "    (none)"];
  for (const relaunch of relaunches) {
    const findings =
      relaunch.findings > 0
        ? `${relaunch.findings} finding(s)`
        : "verdict changes";
    const first =
      relaunch.firstFinding !== undefined
        ? ` — ${clip(relaunch.firstFinding, 140)}`
        : "";
    lines.push(
      `    ${pad(relaunch.record.seq)} ${relaunch.slug}: ${findings}${first}`,
    );
  }
  return lines;
}

/** One row per red run the window's green run closed. */
function renderFailedThenGreen(
  pairs: readonly SinceFailedThenGreen[],
): string[] {
  const lines = [`  failed-then-green (${pairs.length}):`];
  if (pairs.length === 0) return [...lines, "    (none)"];
  for (const pair of pairs) {
    const detail =
      pair.cause !== undefined
        ? formatCause(pair.cause)
        : pair.failedGates.length > 0
          ? `gates red: ${pair.failedGates.join(", ")}`
          : "failed";
    lines.push(
      `    ${pair.slug} ${pair.step}: ${pad(pair.failed.seq)} ${detail} -> ${pad(pair.green.seq)} green`,
    );
  }
  return lines;
}

/** One row per base advance inside the window. */
function renderBaseAdvances(advances: readonly SinceBaseAdvance[]): string[] {
  const lines = [`  base advances (${advances.length}):`];
  if (advances.length === 0) return [...lines, "    (none)"];
  for (const advance of advances) {
    const cause =
      advance.merges.length > 0
        ? `after merges ${advance.merges.map(pad).join(", ")}`
        : "no merge since the slug's previous record";
    lines.push(`    ${pad(advance.record.seq)} ${advance.slug}: ${cause}`);
  }
  return lines;
}

/** One row group per terminal step inside the window. */
function renderLandings(landings: SinceLandings): string[] {
  const groups: Array<[string, SinceLanding[]]> = [
    ["merges", landings.merges],
    ["parks", landings.parks],
    ["finishes", landings.finishes],
    ["cancels", landings.cancels],
  ];
  const lines = ["landings:"];
  for (const [name, group] of groups) {
    lines.push(`  ${name} (${group.length}):`);
    if (group.length === 0) lines.push("    (none)");
    for (const row of group) lines.push(`    ${landingLine(row)}`);
  }
  return lines;
}

/** Renders the report as the operator reads it: one line per row. */
export function renderSince(report: SinceReport): string {
  const lines = [
    renderHeader(report),
    "",
    ...renderTasks(report.tasksTouched),
    "",
    ...renderConcerns(report.concerns),
    "",
    ...renderDebt(report.debtRecords),
    "",
    "rework:",
    ...renderImplementRounds(report.rework.implementRounds),
    ...renderQaRelaunches(report.rework.qaRelaunches),
    ...renderFailedThenGreen(report.rework.failedThenGreen),
    ...renderBaseAdvances(report.rework.baseAdvances),
    "",
    ...renderLandings(report.landings),
  ];
  return `${lines.join("\n")}\n`;
}
