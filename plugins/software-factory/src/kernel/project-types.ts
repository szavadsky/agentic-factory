import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { packageRoot } from "./config/repo-schema.js";

const ARCHITECT_FRAGMENT_PREFIX = "architect-";

/**
 * `prompts/architect-*.md` fragments that belong to the architect prompt
 * structure or step roles rather than a `projectType` overlay.
 */
const NON_PROJECT_TYPE_ARCHITECT_FRAGMENTS = new Set([
  "assignment",
  "body",
  "bounds",
  "epic",
  "goal",
  "repair",
  "review-return",
  "scope",
  "subarchitects",
  "turn",
]);

/**
 * Project types named by `architect-<type>.md` fragments.
 *
 * A trailing `.md` is optional. Names that are not architect fragments, have
 * an empty type suffix, or belong to the architect prompt structure are
 * ignored; duplicate types are collapsed and the result is sorted.
 */
export function projectTypesFromFragmentNames(
  names: readonly string[],
): string[] {
  const types = new Set<string>();
  for (const name of names) {
    const stem = name.endsWith(".md") ? name.slice(0, -".md".length) : name;
    if (!stem.startsWith(ARCHITECT_FRAGMENT_PREFIX)) continue;
    const type = stem.slice(ARCHITECT_FRAGMENT_PREFIX.length);
    if (!type || NON_PROJECT_TYPE_ARCHITECT_FRAGMENTS.has(type)) continue;
    types.add(type);
  }
  return [...types].sort();
}

/**
 * Project types backed by a `prompts/architect-<type>.md` fragment in
 * `promptsDir` (today only `software`).
 */
export function validProjectTypes(
  promptsDir: string = path.join(packageRoot, "prompts"),
): string[] {
  if (!fs.existsSync(promptsDir)) return [];
  const fragmentNames = fs
    .readdirSync(promptsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name);
  return projectTypesFromFragmentNames(fragmentNames);
}

/**
 * Process config `projectType` field schema: empty string clears an inherited
 * `projectType` (e.g. package `software`) to render the domain-neutral prompt;
 * any non-empty value must name a `prompts/architect-<type>.md` fragment.
 */
export const projectTypeSchema = z.string().superRefine((value, ctx) => {
  if (value === "") return;
  const known = validProjectTypes();
  if (known.includes(value)) return;
  ctx.addIssue({
    code: "custom",
    message: `unknown projectType "${value}"; expected a type with a prompts/architect-<type>.md fragment (${known.length > 0 ? known.join(", ") : "none"})`,
  });
});
