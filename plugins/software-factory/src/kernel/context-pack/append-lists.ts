/** The small list sections: steers, PM answers, intent changes, spike findings, task files. */

import { openTask } from "../derive.js";
import { spikeReportPath } from "../spike-report-ref.js";
import { SECTION_HEADINGS } from "./append.js";
import type { ContextPackInput, SpikeFinding } from "./types.js";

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

export function spikeFindingLine(finding: SpikeFinding): string {
  const { slug, finding: text, report, reportResolved, reportRepo } = finding;
  const bytes = Buffer.byteLength(text, "utf8");
  if (report && reportResolved && text) {
    return `- ${slug}: ${report}${reportRepo ? ` in ${reportRepo}` : ""} (${bytes} bytes)`;
  } else if (report && text) {
    return `- ${slug}: sealed report missing at ${report}${reportRepo ? ` in ${reportRepo}` : ""}; fallback finding (${bytes} bytes)`;
  } else if (report) {
    return `- ${slug}: sealed report missing at ${report}${reportRepo ? ` in ${reportRepo}` : ""} (${spikeReportPath(slug)})`;
  } else if (text) {
    return `- ${slug}: no sealed report reference (${bytes} bytes)`;
  }
  return `- ${slug}: no sealed finding recorded (expected ${spikeReportPath(slug)})`;
}

export function appendSpikeFindings(
  lines: string[],
  input: ContextPackInput,
): void {
  if (!input.spikeFindings || input.spikeFindings.length === 0) return;
  lines.push("", SECTION_HEADINGS.spikeFindings);
  for (const finding of [...input.spikeFindings].sort((a, b) =>
    a.slug.localeCompare(b.slug),
  )) {
    lines.push(spikeFindingLine(finding));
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
