/** Acceptance findings for a delivered intent edit. */

import fs from "node:fs";
import type { StepEnv } from "./acceptance/types.js";
import {
  editableRels,
  foreignChanges,
  intentChanged,
  readFile,
} from "./intent-settle.js";
import type { IntentTurn } from "./intent-settle-types.js";
import {
  intentProse,
  parseIntentSlugs,
  unannotatedSections,
} from "./intent-slugs.js";
import { intentRuleFinding } from "./pm/rules.js";

/**
 * A triage edit adds slugs in place: at least one annotation, every earlier
 * annotation kept, no slice left unannotated, and not a word changed. The prose comparison is the deterministic form of "no
 * interpretation": the intent's words, headings and requirements survive.
 */
function annotationFindings(turn: IntentTurn, after: string): string[] {
  const linkedCurrents: { rel: string; before: string; cur: string }[] = [];
  for (const f of turn.linkedFiles) {
    const cur = readFile(f.abs);
    if (cur === null) {
      return [
        `the intent file ${f.rel} is missing; restore it and add the slug annotations`,
      ];
    }
    linkedCurrents.push({ rel: f.rel, before: f.before, cur });
  }
  const totalSlugs =
    parseIntentSlugs(after).length +
    linkedCurrents.reduce((sum, f) => sum + parseIntentSlugs(f.cur).length, 0);
  if (totalSlugs === 0) {
    return [
      `the intent ${turn.rel} still has no [[Slug]] annotation; mark each separately analyzable slice`,
    ];
  }
  if (intentProse(after) !== intentProse(turn.before)) {
    return [
      `the intent ${turn.rel} changed beyond its slug annotations; add annotations in place and keep every word`,
    ];
  }
  const kept = new Set(parseIntentSlugs(after).map((item) => item.slug));
  const dropped = parseIntentSlugs(turn.before)
    .map((item) => item.slug)
    .filter((slug) => !kept.has(slug));
  if (dropped.length > 0) {
    return [
      `the intent ${turn.rel} lost the existing annotation(s) ${dropped.map((slug) => `[[${slug}]]`).join(", ")}; keep every existing annotation`,
    ];
  }
  const missing = unannotatedSections(after);
  if (missing.length > 0) {
    return [
      `the intent ${turn.rel} still has sections without a [[Slug]] annotation: ${missing.map((heading) => `"${heading}"`).join(", ")}; annotate each in place`,
    ];
  }
  const missingLinkedRels: string[] = [];
  const missingHeadings: string[] = [];
  for (const f of linkedCurrents) {
    if (intentProse(f.cur) !== intentProse(f.before)) {
      return [
        `the intent ${f.rel} changed beyond its slug annotations; add annotations in place and keep every word`,
      ];
    }
    const linkedKept = new Set(
      parseIntentSlugs(f.cur).map((item) => item.slug),
    );
    const linkedDropped = parseIntentSlugs(f.before)
      .map((item) => item.slug)
      .filter((slug) => !linkedKept.has(slug));
    if (linkedDropped.length > 0) {
      return [
        `the intent ${f.rel} lost the existing annotation(s) ${linkedDropped.map((slug) => `[[${slug}]]`).join(", ")}; keep every existing annotation`,
      ];
    }
    const linkedMissing = unannotatedSections(f.cur);
    if (linkedMissing.length > 0) {
      missingLinkedRels.push(f.rel);
      missingHeadings.push(...linkedMissing);
    }
  }
  if (missingHeadings.length > 0) {
    return [
      `the intent ${missingLinkedRels.join(", ")} still has sections without a [[Slug]] annotation: ${missingHeadings.map((heading) => `"${heading}"`).join(", ")}; annotate each in place`,
    ];
  }
  return [];
}

/** Findings for a delivered intent edit that is missing, unchanged or foreign. */
export async function intentFindings(
  runtime: StepEnv,
  turn: IntentTurn,
  outcome: { status?: string },
): Promise<string[]> {
  if (outcome.status !== "done") return [];
  const after = readFile(turn.file);
  if (after === null)
    return [
      turn.annotate
        ? `the intent file ${turn.rel} is missing; restore it and add the slug annotations`
        : `the intent file ${turn.rel} is missing; restore it and carry the steer`,
    ];
  if (!intentChanged(turn))
    return [
      turn.annotate
        ? `the intent ${turn.rel} is unchanged; add a [[Slug]] annotation to each separately analyzable slice`
        : `the intent ${turn.rel} is unchanged; carry the steer's words into it`,
    ];
  if (turn.annotate) {
    const findings = annotationFindings(turn, after);
    if (findings.length > 0) return findings;
  }
  if (
    turn.repoRel !== undefined &&
    readFile(turn.notePath) !== turn.noteBefore
  ) {
    // The repair ask starts from the note the owner wrote, not the agent's
    // stray edit; the source edit is left for the retry to keep or redo.
    fs.writeFileSync(turn.notePath, turn.noteBefore, "utf8");
    return [
      intentRuleFinding(
        "the goal note is a pointer; leave it untouched and edit the repo file it names",
      ),
    ];
  }
  const foreign = await foreignChanges(runtime, turn);
  return foreign.length === 0
    ? []
    : [
        intentRuleFinding(
          `the intent turn changed ${foreign.join(", ")}; edit only ${editableRels(turn)}`,
        ),
      ];
}
