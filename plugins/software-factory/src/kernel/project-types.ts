import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { packageRoot } from "./config/repo-schema.js";

/** The include-relative directory naming one fragment per project type. */
const PROJECT_TYPE_DIR = "project-type";

/** The template identity in `name` without a trailing `.md`, slashes normalized. */
function stemOf(name: string): string {
  const stem = name.endsWith(".md") ? name.slice(0, -".md".length) : name;
  return stem.startsWith("include/")
    ? stem.slice("include/".length)
    : stem;
}

/**
 * Project types named by `include/project-type/<type>.md` fragments among
 * `names` (identities relative to a prompts root, or include-relative
 * names). Addenda never name a type. Duplicate types are collapsed and the
 * result is sorted.
 */
export function projectTypesFromFragmentNames(
  names: readonly string[],
): string[] {
  const types = new Set<string>();
  for (const name of names) {
    const stem = stemOf(name);
    if (stem.endsWith(".addendum")) continue;
    const match = /^project-type\/([^/]+)$/.exec(stem);
    if (match?.[1]) types.add(match[1]);
  }
  return [...types].sort();
}

/**
 * Project types backed by a `prompts/include/project-type/<type>.md`
 * fragment in `promptsDir` (today only `software`).
 */
export function validProjectTypes(
  promptsDir: string = path.join(packageRoot, "prompts"),
): string[] {
  const dir = path.join(promptsDir, "include", PROJECT_TYPE_DIR);
  if (!fs.existsSync(dir)) return [];
  const names = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith(".md") &&
        !entry.name.endsWith(".addendum.md"),
    )
    .map((entry) => entry.name);
  return projectTypesFromFragmentNames(
    names.map((name) => `include/${PROJECT_TYPE_DIR}/${name}`),
  );
}

/**
 * Process config `projectType` field schema: empty string clears an inherited
 * `projectType` (e.g. package `software`) to render the domain-neutral prompt;
 * any non-empty value must name a `prompts/include/project-type/<type>.md`
 * fragment.
 */
export const projectTypeSchema = z.string().superRefine((value, ctx) => {
  if (value === "") return;
  const known = validProjectTypes();
  if (known.includes(value)) return;
  ctx.addIssue({
    code: "custom",
    message: `unknown projectType "${value}"; expected a type with a prompts/include/project-type/<type>.md fragment (${known.length > 0 ? known.join(", ") : "none"})`,
  });
});
