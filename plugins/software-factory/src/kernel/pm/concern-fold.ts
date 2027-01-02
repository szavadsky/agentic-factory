/**
 * Concerns a task cites: the section the kernel writes into its body, and the
 * checks that folding one into an existing task changes nothing else of it.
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

/** What a cited concern asks of the task: judge it, do not inherit it. */
export const FOLD_VALIDITY_ASK =
  "judge whether it is valid; address it or report it invalid with evidence";

/** The heading of a cited concern's or debt's section: the word, then an id, which always carries a digit. */
export const FOLD_HEADING = /^##\s+(?:Concern|Debt|Debts)\s+(?=\S*\d)\S+/;

/** The section a task body carries for a concern it cites. */
export function concernFoldSection(id: string, text: string): string {
  return `## Concern ${id}\n\n${text.trim()}\n\n${FOLD_VALIDITY_ASK}`;
}

export function collapseWhitespace(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * Finds the text of every cited concern, first raise wins. A concern is keyed
 * by every reference it carries: its recorded id, its legacy recorded id, its
 * own id, and each identity concernIdentitiesForRecord yields; a forward line
 * by its forward and legacy-forward ids. Cited keys with no raising record
 * stay absent. `present` maps each text to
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
        `task "${slug}" was edited beyond its fold; changed: ${changed.join(", ")}. A fold adds only ids to \`concerns:\`.`,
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
        `task "${slug}" was edited beyond its fold (body); its body no longer contains the previous text. A fold adds only ids to \`concerns:\`.`,
      ),
    );
  }

  return findings;
}
