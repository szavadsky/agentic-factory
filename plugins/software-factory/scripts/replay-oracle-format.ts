/** Formatting helpers for the temporary task-leg replay oracle trace. */

import type { Action } from "../src/kernel/types.js";
import type {
  ReplayDifference,
  ReplayResult,
  ReplaySnapshot,
  ReplayTaskSnapshot,
} from "./replay-oracle-types.js";

function formatAction(action: Action | null): string {
  if (!action) return "none";
  if (action.kind === "step") return `step:${action.step}@r${action.round}`;
  if (action.kind === "park") return `park:${action.cause.kind}`;
  return action.kind;
}

function formatCounts(task: ReplayTaskSnapshot): string {
  const launches = Object.entries(task.counts.launches)
    .map(
      ([step, c]) =>
        `${step}=${c.glitches}g/${c.changeRequests}c/${c.failures}f`,
    )
    .join(",");
  return `turns=${task.counts.turns} settler=${task.counts.settlerCalls}${
    launches ? ` launches[${launches}]` : ""
  }`;
}

function formatPending(task: ReplayTaskSnapshot): string {
  const parts: string[] = [];
  if (task.pending.pendingSignal) {
    parts.push(`signal:${task.pending.pendingSignal.kind}`);
  }
  if (task.pending.park) parts.push(`park:${task.pending.park.kind}`);
  if (task.pending.verdictEdit) parts.push("verdict-edit");
  return parts.length > 0 ? parts.join(",") : "none";
}

function formatTaskLine(slug: string, task: ReplayTaskSnapshot): string {
  const pos = task.position;
  const flags = [
    pos.gateFix ? "gateFix" : "",
    pos.gateLastCall ? "gateLastCall" : "",
    pos.syncRetry ? "syncRetry" : "",
  ]
    .filter(Boolean)
    .join(",");
  const flagSuffix = flags ? ` (${flags})` : "";
  return `  ${slug}: ${pos.status}/${pos.phase} r${pos.round}${flagSuffix} | pending=${formatPending(task)} | ${formatCounts(task)} | next=${formatAction(task.nextAction)}`;
}

function formatDiffLine(diff: ReplayDifference): string {
  const who = diff.slug ? ` [${diff.slug}]` : "";
  const intent = diff.intentSlugs?.map((slug) => ` [[${slug}]]`).join("") ?? "";
  return `  DIFF #${diff.seq} ${diff.step}${who}${intent} (${diff.category}) ${diff.path}: baseline=${JSON.stringify(diff.baseline)} candidate=${JSON.stringify(diff.candidate)}`;
}

function groupDiffsByIndex(
  diffs: readonly ReplayDifference[],
): Map<number, ReplayDifference[]> {
  const grouped = new Map<number, ReplayDifference[]>();
  for (const diff of diffs) {
    const list = grouped.get(diff.index) ?? [];
    list.push(diff);
    grouped.set(diff.index, list);
  }
  return grouped;
}

function formatSnapshotHeader(
  snap: ReplaySnapshot,
  hasRestartDiff: boolean,
): string {
  const endedMark = snap.ended ? "" : " (unfinished)";
  const slugMark = snap.slug ? ` slug=${snap.slug}` : "";
  const restartTag = hasRestartDiff ? "RESTART-DIFF" : "restart=ok";
  return `#${snap.seq} ${snap.actor}:${snap.step}${slugMark} r${snap.round}${endedMark} | goal=${snap.goal} iter=${snap.iteration} interrupted=${snap.interrupted} | ${restartTag}`;
}

function visibleDiffLines(
  diffs: readonly ReplayDifference[],
  slug?: string,
): string[] {
  return diffs
    .filter((diff) => !slug || !diff.slug || diff.slug === slug)
    .map(formatDiffLine);
}

/** Formats a readable per-record trace with restart and comparison diffs. */
export function formatReplayTrace(
  result: ReplayResult,
  opts: { slug?: string } = {},
): string {
  const restartByIndex = groupDiffsByIndex(result.restartDiffs);
  const compByIndex = groupDiffsByIndex(result.comparisonDiffs);
  const lines: string[] = [];

  for (const snap of result.snapshots) {
    const rDiffs = restartByIndex.get(snap.index) ?? [];
    const cDiffs = compByIndex.get(snap.index) ?? [];
    lines.push(formatSnapshotHeader(snap, rDiffs.length > 0));
    const taskSlugs = opts.slug
      ? Object.keys(snap.tasks).filter((s) => s === opts.slug)
      : Object.keys(snap.tasks);
    for (const slug of taskSlugs) {
      lines.push(formatTaskLine(slug, snap.tasks[slug]!));
    }
    lines.push(...visibleDiffLines(rDiffs, opts.slug));
    lines.push(...visibleDiffLines(cDiffs, opts.slug));
  }

  lines.push(
    `summary: ${result.snapshots.length} record(s), ${result.restartDiffs.length} restart diff(s), ${result.comparisonDiffs.length} comparison diff(s), ok=${result.ok}`,
  );
  return lines.join("\n");
}
