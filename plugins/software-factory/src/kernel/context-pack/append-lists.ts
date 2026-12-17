/** The small list sections: steers, PM answers, intent changes, spike findings, task files. */

import { openTask } from "../derive.js";
import { spikeReportPath } from "../spike-report.js";
import { SECTION_HEADINGS } from "./append.js";
import type { ContextPackInput } from "./types.js";

export function appendSteers(lines: string[], input: ContextPackInput): void {
  lines.push("", SECTION_HEADINGS.steers);
  if (input.steers.length === 0) {
    lines.push("- none");
    return;
  }
  const heldBySteer = new Map(
    (input.holds ?? []).map((hold) => [hold.steer, hold]),
  );
  for (const steer of input.steers) {
    lines.push(
      `- ${steer.id}: ${steer.relPath}${steer.urgent ? " (urgent)" : ""}`,
    );
    const hold = heldBySteer.get(steer.id);
    if (hold?.goal) lines.push("  - holds: goal");
    else if (hold && hold.slugs.length > 0) {
      lines.push(`  - holds: ${[...hold.slugs].sort().join(", ")}`);
    }
  }
}

export function appendPmAnswers(
  lines: string[],
  input: ContextPackInput,
): void {
  lines.push("", SECTION_HEADINGS.pmAnswers);
  lines.push(
    input.pmAnswers && input.pmAnswers.length > 0
      ? input.pmAnswers.join("\n")
      : "- none",
  );
}

export function appendIntentChanges(
  lines: string[],
  input: ContextPackInput,
): void {
  if (!input.intentChanges || input.intentChanges.length === 0) return;
  lines.push("", SECTION_HEADINGS.intentChanges);
  for (const change of input.intentChanges) {
    lines.push(
      `- ${change.steer} (${change.relPath}) — intent turn ${change.record}`,
    );
    if (change.diff !== undefined) {
      lines.push("", "```diff");
      for (const diffLine of change.diff.split("\n")) {
        lines.push(diffLine);
      }
      lines.push("```");
    } else {
      lines.push(
        `  - not carried: ${change.failure ?? "no outcome recorded"}; the steer still needs the architect`,
      );
    }
  }
}

export function appendSpikeFindings(
  lines: string[],
  input: ContextPackInput,
): void {
  if (!input.spikeFindings || input.spikeFindings.length === 0) return;
  lines.push("", SECTION_HEADINGS.spikeFindings);
  for (const { slug, finding } of [...input.spikeFindings].sort((a, b) =>
    a.slug.localeCompare(b.slug),
  )) {
    lines.push(
      `- ${slug}: ${spikeReportPath(slug)} (${Buffer.byteLength(finding, "utf8")} bytes)`,
    );
  }
}

export function appendTaskFiles(
  lines: string[],
  input: ContextPackInput,
): void {
  lines.push("", SECTION_HEADINGS.taskFiles);
  // One host path, not repeated on every row.
  lines.push(`- directory: ${input.tasksDir}`);
  for (const task of [...input.tasks]
    .filter((task) => openTask(input.state.tasks[task.slug]))
    .sort((a, b) => a.slug.localeCompare(b.slug))) {
    lines.push(`- ${task.slug}.md`);
  }
}
