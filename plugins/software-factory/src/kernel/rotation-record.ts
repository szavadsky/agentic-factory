/**
 * Computes per-launch yardsticks over the launch's run-log window, appends a
 * `RotationEntry` block to the rotation journal, and formats the delta vs the
 * previous entry.
 */

import fs from "node:fs";
import path from "node:path";
import {
  configFilePaths,
  loadConfigs,
  resolveGoalPaths,
  resolveLaunchTarget,
} from "./config.js";
import type { RotationPolicy } from "./config/rotation-policy-types.js";
import { DEFAULT_ROLE_BY_STEP, goalTotals, rolesByStep } from "./metrics.js";
import type { PriceTable } from "./pricing.js";
import { appendRotationEntry, lastRotationEntry } from "./rotation-journal.js";
import {
  assertExistingFile,
  loadRotationPolicy,
  resolvePolicyDimensions,
} from "./rotation-list.js";
import type {
  LaunchWindow,
  RotationEntry,
  RotationRecordOptions,
  RotationRecordResult,
  RotationYardsticks,
} from "./rotation-types.js";
import { SLOW_FAST_MODE_STEP } from "./slow-fast.js";
import { createArtifactStore } from "./store-backend.js";
import type { GoalPaths, SlowFastMode, StepRecord, TaskFile } from "./types.js";

const EMPTY_PRICE_TABLE: PriceTable = {};
const LOG_TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))(?:\s|$)/;

function validateLaunchId(launchId: string): void {
  if (
    launchId.trim() === "" ||
    launchId === "." ||
    launchId === ".." ||
    launchId.includes("/") ||
    launchId.includes("\\")
  ) {
    throw new Error(`invalid launch id "${launchId}"`);
  }
}

function resolveRunLogPath(paths: GoalPaths, launchId: string): string {
  const name = `run-${launchId}.log`;
  const primary = path.join(paths.recordsDir, "logs", name);
  if (fs.existsSync(primary)) return primary;
  const legacy = path.join(paths.goalDir, "logs", name);
  if (!fs.existsSync(paths.recordsDir) && fs.existsSync(legacy)) {
    return legacy;
  }
  return primary;
}

/** Parses first and last ISO-8601 timestamps from a launch's run log. */
export function readLaunchWindow(
  logPath: string,
  launchId = path.basename(logPath),
): LaunchWindow {
  const resolved = assertExistingFile(
    logPath,
    `run log for launch "${launchId}"`,
  );
  const text = fs.readFileSync(resolved, "utf8");
  let firstMs: number | undefined;
  let lastMs: number | undefined;
  for (const line of text.split(/\r?\n/)) {
    const match = LOG_TIMESTAMP.exec(line);
    if (!match?.[1]) continue;
    const ms = Date.parse(match[1]);
    if (!Number.isFinite(ms)) continue;
    firstMs = firstMs === undefined ? ms : Math.min(firstMs, ms);
    lastMs = lastMs === undefined ? ms : Math.max(lastMs, ms);
  }
  if (firstMs === undefined || lastMs === undefined) {
    throw new Error(`run log has no timestamps: ${resolved}`);
  }
  return { logPath: resolved, firstMs, lastMs };
}

/** Filters records whose `startedAt` falls within `[window.firstMs, window.lastMs]`. */
export function recordsInLaunchWindow(
  records: readonly StepRecord[],
  window: Pick<LaunchWindow, "firstMs" | "lastMs">,
): StepRecord[] {
  return records.filter((record) => {
    const startedMs = Date.parse(record.startedAt);
    return (
      Number.isFinite(startedMs) &&
      startedMs >= window.firstMs &&
      startedMs <= window.lastMs
    );
  });
}

function windowSlowFastMode(
  records: readonly StepRecord[],
): SlowFastMode | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i];
    if (rec?.step === SLOW_FAST_MODE_STEP && rec.slowFastMode) {
      return rec.slowFastMode;
    }
  }
  return undefined;
}

/** Computes launch yardsticks over a launch-window subset of records, weighting turns by `policy.relativeCost`. */
export function computeLaunchYardsticks(input: {
  records: readonly StepRecord[];
  tasks: readonly TaskFile[];
  roleByStep: Record<string, string>;
  policy: RotationPolicy;
  window: Pick<LaunchWindow, "firstMs" | "lastMs">;
}): RotationYardsticks {
  const totals = goalTotals(
    input.records,
    input.roleByStep,
    EMPTY_PRICE_TABLE,
    undefined,
    undefined,
    input.tasks,
  );
  const mergedTasks = totals.merged.length;
  let totalRelCost = 0;
  for (const [alias, group] of Object.entries(totals.aliases)) {
    const weight = input.policy.relativeCost[alias] ?? 1;
    totalRelCost += group.turns * weight;
  }
  const wallSec = Math.max(
    0,
    (input.window.lastMs - input.window.firstMs) / 1000,
  );
  const wastedTurnShare =
    totals.turns > 0 ? totals.waste.turns / totals.turns : 0;

  return {
    mergedTasks,
    relCostPerMerged: mergedTasks > 0 ? totalRelCost / mergedTasks : null,
    tokensPerMerged: mergedTasks > 0 ? totals.tokens / mergedTasks : null,
    wallSecPerMerged: mergedTasks > 0 ? wallSec / mergedTasks : null,
    wastedTurnShare,
  };
}

function detectChangedDimension(
  policy: RotationPolicy,
  previous: RotationEntry | undefined,
  currentValues: Record<string, string>,
): string | null {
  if (!previous) return null;
  const checked = new Set<string>();
  for (const id of policy.order) {
    checked.add(id);
    const prev = previous.values[id];
    const curr = currentValues[id];
    if (prev !== undefined && curr !== undefined && prev !== curr) return id;
  }
  for (const dim of policy.dimensions) {
    if (checked.has(dim.id)) continue;
    const prev = previous.values[dim.id];
    const curr = currentValues[dim.id];
    if (prev !== undefined && curr !== undefined && prev !== curr)
      return dim.id;
  }
  return null;
}

/** Computes yardsticks for `opts.launch` and appends a `RotationEntry` to `opts.journalPath`. */
export async function recordRotation(
  opts: RotationRecordOptions,
): Promise<RotationRecordResult> {
  validateLaunchId(opts.launch);
  const policyPath = path.resolve(opts.policyPath);
  const policy = loadRotationPolicy(policyPath);
  if (opts.runConfigPath !== undefined) {
    assertExistingFile(opts.runConfigPath, "run config");
  }
  if (!fs.existsSync(path.resolve(opts.repo))) {
    throw new Error(`repo path not found: ${opts.repo}`);
  }
  const target = resolveLaunchTarget(opts.repo);
  const configs = loadConfigs(target, { runConfigPath: opts.runConfigPath });
  const paths = resolveGoalPaths(configs, target, opts.goal);
  const logPath = resolveRunLogPath(paths, opts.launch);
  const window = readLaunchWindow(logPath, opts.launch);

  const store = createArtifactStore(paths, configs.process.taskTypes);
  const [allRecords, tasks] = await Promise.all([
    store.listRecords(),
    store.listTasks(),
  ]);
  const windowRecords = recordsInLaunchWindow(allRecords, window);
  const roleByStep = {
    ...DEFAULT_ROLE_BY_STEP,
    ...rolesByStep(configs.process.flows),
  };
  const yardsticks = computeLaunchYardsticks({
    records: windowRecords,
    tasks,
    roleByStep,
    policy,
    window,
  });

  const dimensions = await resolvePolicyDimensions({
    policy,
    policyPath,
    configs,
    target,
    now: opts.now,
    slowFastModeOverride: windowSlowFastMode(windowRecords),
  });
  const values: Record<string, string> = {};
  for (const dim of dimensions) {
    values[dim.id] = dim.current;
  }

  const journalPath = path.resolve(opts.journalPath);
  const previous = lastRotationEntry(journalPath);
  const changed = detectChangedDimension(policy, previous, values);
  const runConfig =
    configs.files?.run ??
    configFilePaths(target, { runConfigPath: opts.runConfigPath }).run;

  const entry: RotationEntry = {
    launch: opts.launch,
    runConfig,
    repo: target.root,
    changed,
    values,
    yardsticks,
  };
  appendRotationEntry(journalPath, entry);

  return { entry, previous, journalPath };
}

function signed(value: number, format: (n: number) => string): string {
  const prefix = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${prefix}${format(Math.abs(value))}`;
}

function formatMetricDelta(
  label: string,
  curr: number | null,
  prev: number | null | undefined,
  formatVal: (n: number) => string,
  formatDiff: (n: number) => string = formatVal,
): string {
  const currText = curr === null ? "null" : formatVal(curr);
  if (prev === undefined) {
    return `  ${label.padEnd(18)} ${currText}`;
  }
  const prevText = prev === null ? "null" : formatVal(prev);
  const deltaText =
    curr !== null && prev !== null ? signed(curr - prev, formatDiff) : "n/a";
  return `  ${label.padEnd(18)} ${currText} (delta ${deltaText}; prev ${prevText})`;
}

/** Formats the `rotate record` output line and yardstick delta against the previous entry. */
export function renderRotationRecord(result: RotationRecordResult): string {
  const { entry, previous, journalPath } = result;
  const y = entry.yardsticks;
  const py = previous?.yardsticks;
  const header = `Recorded launch ${entry.launch} to ${journalPath} (changed: ${entry.changed ?? "none"})`;
  const section = previous
    ? `Delta vs ${previous.launch}:`
    : "Baseline (no previous rotation entry):";
  const lines = [
    header,
    section,
    formatMetricDelta("mergedTasks:", y.mergedTasks, py?.mergedTasks, (n) =>
      String(Math.round(n)),
    ),
    formatMetricDelta(
      "relCostPerMerged:",
      y.relCostPerMerged,
      py?.relCostPerMerged,
      (n) => n.toFixed(2),
    ),
    formatMetricDelta(
      "tokensPerMerged:",
      y.tokensPerMerged,
      py?.tokensPerMerged,
      (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1)),
    ),
    formatMetricDelta(
      "wallSecPerMerged:",
      y.wallSecPerMerged,
      py?.wallSecPerMerged,
      (n) => `${n.toFixed(1)}s`,
    ),
    formatMetricDelta(
      "wastedTurnShare:",
      y.wastedTurnShare,
      py?.wastedTurnShare,
      (n) => `${(n * 100).toFixed(1)}%`,
      (n) => `${(n * 100).toFixed(1)}pp`,
    ),
  ];
  return lines.join("\n");
}
