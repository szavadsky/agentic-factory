/**
 * The concern-fold protocol shared by the concerns turn and the plan-check
 * turn: the validity ask a folded task's brief carries, and the checks that
 * the brief carries each folded key's text with it.
 */

import { recordedConcernId } from "../../core/concerns.js";
import type { StepRecord } from "../types.js";
import { pmRuleFinding } from "./rules.js";

/**
 * The validity ask a folded task's brief carries after the concern text,
 * verbatim: the task judges the concern instead of inheriting the PM's fold.
 * The PM prompt renders this constant, so the two cannot drift.
 */
export const FOLD_VALIDITY_ASK =
  "judge whether it is valid; address it or report it invalid with evidence";

function collapseWhitespace(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * Finds the text of every cited concern, first raise wins. Cited keys name
 * brief-listed concerns, so each resolves; a key with no raising record is
 * left out and its brief check is skipped.
 */
export function concernTexts(
  records: readonly StepRecord[],
  ids: ReadonlySet<string>,
): Map<string, string> {
  const texts = new Map<string, string>();
  for (const rec of records) {
    for (const concern of rec.outcome?.concerns ?? []) {
      const id = recordedConcernId(concern);
      if (ids.has(id) && !texts.has(id)) texts.set(id, concern.text);
    }
  }
  return texts;
}

/**
 * Findings for a task that gains concern keys without carrying them: each
 * key's brief must hold the concern text with the validity ask, so the task
 * judges the concern it owns. Keys with no known text (debt ids) are skipped.
 */
export function foldBriefFindings(
  slug: string,
  body: string,
  gained: readonly string[],
  texts: ReadonlyMap<string, string>,
): string[] {
  const known = gained.filter((key) => texts.has(key));
  if (known.length === 0) return [];
  const findings: string[] = [];
  const brief = collapseWhitespace(body);
  for (const key of known) {
    const text = collapseWhitespace(texts.get(key) ?? "");
    if (text && !brief.includes(text)) {
      findings.push(
        pmRuleFinding(
          "fold-brief",
          `task "${slug}" folds ${key} but its brief carries no concern text; carry the text with the validity ask`,
        ),
      );
    }
  }
  if (!brief.includes(FOLD_VALIDITY_ASK)) {
    findings.push(
      pmRuleFinding(
        "fold-brief",
        `task "${slug}" folds a concern but its brief carries no validity ask ("${FOLD_VALIDITY_ASK}")`,
      ),
    );
  }
  return findings;
}
