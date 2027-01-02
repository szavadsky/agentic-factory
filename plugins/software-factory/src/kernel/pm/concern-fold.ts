/**
 * The concern-fold protocol shared by the concerns turn and the plan-check
 * turn: the canonical fold section (heading plus validity ask) a folded
 * task's brief carries, and the fold-only checks that a fold edit only adds
 * concern keys and extends the brief.
 */

import {
  legacyRecordedConcernId,
  recordedConcernId,
} from "../../core/concerns.js";
import {
  concernIdentitiesForRecord,
  forwardConcernId,
  legacyForwardConcernId,
} from "../concern-identities.js";
import type { StepRecord, TaskFile } from "../types.js";
import { pmRuleFinding } from "./rules.js";

/**
 * The validity ask a folded task's brief carries after the concern text,
 * verbatim: the task judges the concern instead of inheriting the PM's fold.
 * The PM prompt renders this constant, so the two cannot drift.
 */
export const FOLD_VALIDITY_ASK =
  "judge whether it is valid; address it or report it invalid with evidence";

/**
 * The canonical fold-section heading: an `##` heading naming a concern or debt
 * (or debts), followed by a parenthetical noting the fold by the PM.
 */
export const FOLD_HEADING =
  /^##\s+(?:Concern|Debt|Debts)\s+\S+.*\([^)]*by the PM;/;

/**
 * The canonical fold section a folded task's brief carries for a concern:
 * its heading, the concern text, and the validity ask.
 */
export function concernFoldSection(id: string, text: string): string {
  return `## Concern ${id} (folded by the PM; cited)\n\n${text.trim()}\n\n${FOLD_VALIDITY_ASK}`;
}

export function collapseWhitespace(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * Finds the text of every cited concern, first raise wins. A concern is keyed
 * by every reference it carries: its recorded id, its legacy recorded id, its
 * own id, and each identity concernIdentitiesForRecord yields; a forward line
 * by its forward and legacy-forward ids. Cited keys with no raising record
 * stay absent, so their brief check is skipped. `present` maps each text to
 * the form the judged turn read it in.
 */
export function concernTexts(
  records: readonly StepRecord[],
  ids: ReadonlySet<string>,
  present: (text: string) => string = (text) => text,
): Map<string, string> {
  const texts = new Map<string, string>();
  const add = (key: string, text: string) => {
    if (ids.has(key) && !texts.has(key)) texts.set(key, present(text));
  };
  for (const rec of records) {
    for (const concern of rec.outcome?.concerns ?? []) {
      add(recordedConcernId(concern), concern.text);
      add(legacyRecordedConcernId(concern), concern.text);
      if (concern.id) add(concern.id, concern.text);
      for (const identity of concernIdentitiesForRecord(rec, concern)) {
        add(identity, concern.text);
      }
    }
    for (const text of rec.outcome?.forward ?? []) {
      add(forwardConcernId(text), text);
      add(legacyForwardConcernId(text), text);
    }
  }
  return texts;
}

/**
 * The fields a fold edit changed beyond the ones a fold is allowed to touch:
 * every field except `concerns`, `body`, and `revision`.
 */
function foldChangedFields(before: TaskFile, after: TaskFile): string[] {
  const excluded = new Set(["body", "concerns", "revision"]);
  const beforeRecord = before as unknown as Record<string, unknown>;
  const afterRecord = after as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed: string[] = [];
  for (const key of keys) {
    if (excluded.has(key)) continue;
    if (
      JSON.stringify(beforeRecord[key]) !== JSON.stringify(afterRecord[key])
    ) {
      changed.push(key);
    }
  }
  return changed;
}

/**
 * Findings for an edit that purports to fold concerns into a task: a fold may
 * only add concern keys to `concerns`, extend `body`, and leave `revision`
 * unchanged or bump it by one. Changing any other field, dropping a previous
 * concern key, moving `revision` anywhere else, or losing the previous body
 * text (compared whitespace-collapsed) makes the edit more than a fold.
 */
export function foldEditFindings(
  slug: string,
  before: TaskFile,
  after: TaskFile,
): string[] {
  const findings: string[] = [];

  const changed = foldChangedFields(before, after);
  if (changed.length > 0) {
    findings.push(
      pmRuleFinding(
        "fold-only",
        `task "${slug}" was edited beyond its fold; changed: ${changed.join(", ")}. A fold adds only concern keys and their text with the validity ask, never re-derives the brief or changes another field.`,
      ),
    );
  }

  const afterConcernKeys = new Set(after.concerns ?? []);
  for (const key of before.concerns ?? []) {
    if (!afterConcernKeys.has(key)) {
      findings.push(
        pmRuleFinding(
          "fold-only",
          `task "${slug}" was edited beyond its fold; it drops previous concern ${key}. A fold only adds concern keys.`,
        ),
      );
    }
  }

  const beforeRevision = before.revision ?? 0;
  const afterRevision = after.revision ?? beforeRevision;
  if (
    afterRevision !== beforeRevision &&
    afterRevision !== beforeRevision + 1
  ) {
    findings.push(
      pmRuleFinding(
        "fold-only",
        `task "${slug}" was edited beyond its fold; revision changes from ${beforeRevision} to ${afterRevision}, while a fold keeps revision unchanged or bumps it by one.`,
      ),
    );
  }

  const oldBody = collapseWhitespace(before.body ?? "");
  const newBody = collapseWhitespace(after.body ?? "");
  if (oldBody && !newBody.includes(oldBody)) {
    findings.push(
      pmRuleFinding(
        "fold-only",
        `task "${slug}" was edited beyond its fold (body); its brief no longer contains the previous body text. A fold only extends the brief with the concern text and validity ask, never re-derives it.`,
      ),
    );
  }

  return findings;
}
