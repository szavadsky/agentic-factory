/** Simple-upscope concern handoff to the task's first step: ask, offered ids, and delivery checks. */

import { oneLine } from "../core/text.js";
import { deriveConcerns } from "./concern-dispositions.js";
import { simpleUpscopeConcernIds } from "./follow-up-review.js";
import type { Outcome, StepRecord, TaskFile } from "./types.js";

interface SimpleUpscopeConcern {
  id: string;
  text?: string;
  evidence?: string;
}

/** The cited concern details a PM-marked simple upscope asks its first step to judge. */
export function simpleUpscopeConcerns(
  task: Pick<TaskFile, "simpleUpscope" | "concerns">,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
): SimpleUpscopeConcern[] {
  const ids = simpleUpscopeConcernIds(task, tasks, records);
  if (ids.length === 0) return [];
  const { concerns } = deriveConcerns(records, { tasks });
  return ids.map((id) => {
    const concern = concerns.get(id);
    return {
      id,
      ...(concern?.text ? { text: concern.text } : {}),
      ...(concern?.evidence ? { evidence: concern.evidence } : {}),
    };
  });
}

/** The first-step prompt ask for a PM-marked simple upscope, empty otherwise. */
export function simpleUpscopeAsk(
  task: Pick<TaskFile, "simpleUpscope" | "concerns">,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
): string {
  const concerns = simpleUpscopeConcerns(task, tasks, records);
  if (concerns.length === 0) return "";
  const named = concerns
    .map(({ id, text, evidence }) => {
      const said = text ? `: ${oneLine(text)}` : "";
      const source = evidence ? ` (evidence: ${oneLine(evidence)})` : "";
      return `\`${id}\`${said}${source}`;
    })
    .join("; ");
  return (
    `${named} — PM-marked simple upscope: judge whether it is valid; ` +
    "if not, record it in concernDismissals with its id and reason, end " +
    "`no-commit` with `why: already-done` and the evidence when the task only " +
    "addresses it, or drop only that part and continue when it is part of larger work"
  );
}

/** Delivery findings for dismissal entries outside the task's offered simple-upscope ids. */
export function concernDismissalFindings(
  outcome: Pick<Outcome, "concernDismissals">,
  concernIds: readonly string[],
): string[] {
  const entries = outcome.concernDismissals ?? [];
  if (entries.length === 0) return [];
  if (concernIds.length === 0) {
    return [
      "concernDismissals is only offered to the first step of a task marked simpleUpscope",
    ];
  }
  const allowed = new Set(concernIds);
  const seen = new Set<string>();
  const findings: string[] = [];
  for (const entry of entries) {
    if (!allowed.has(entry.id)) {
      findings.push(
        `unknown simple upscope concern id "${entry.id}": the task cites ${concernIds.join(", ")}`,
      );
    }
    if (seen.has(entry.id)) {
      findings.push(`duplicate concernDismissals entry for "${entry.id}"`);
    }
    seen.add(entry.id);
  }
  return findings;
}
