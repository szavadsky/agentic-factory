/**
 * Shared task-design fixture helpers: the plan excerpt fixture, canonical
 * fold, and task-file builders used by task-design.test.ts and
 * task-design-pm.test.ts.
 */
import { carryDesign } from "../../src/kernel/task-design.js";
import { simpleTask } from "./e2e-helpers.js";

export const PLAN = [
  "# Plan",
  "",
  "## Design",
  "",
  "The chosen design is extraction, not paraphrase.",
  "",
  "## M1 — work",
  "",
  "Preamble line.",
  "",
  "- alpha — do alpha.",
  "",
  "## Next",
  "",
  "Other text.",
].join("\n");

export const DESIGN_TEXT =
  "## Design\n\nThe chosen design is extraction, not paraphrase.";

export const FOLD = `## Concern c-96e10a1de8 (folded by the PM; risk, architect; raised by alpha review r1)\n\nthe retry window drops head names\n\njudge whether it is valid; address it or report it invalid with evidence`;

export function carried(body: string, extracted: string): string {
  const result = carryDesign(body, extracted);
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result.text;
}

export function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

export function designTask(
  selector: string,
  body = "Why: alpha.",
  slug = "alpha",
  file = "alpha.txt",
): string {
  return simpleTask(slug, file, { body }).replace(
    "source: plan",
    `design: ["${selector}"]\nsource: plan`,
  );
}
