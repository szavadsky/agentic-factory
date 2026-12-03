/**
 * Landing squash commit message template validation and rendering.
 */

import type { CommitMessageVars } from "./commit-message-types.js";

export type { CommitMessageVars } from "./commit-message-types.js";

/** Supported placeholder names inside `repo.yaml` `commitMessageTemplate`. */
export const COMMIT_MESSAGE_PARAMS = [
  "taskSlug",
  "taskShortDescription",
  "shortAgenticDescriptionOfChanges",
  "relatedIntentSlugs",
] as const;

const KNOWN_PARAMS: ReadonlySet<string> = new Set(COMMIT_MESSAGE_PARAMS);

const PLACEHOLDER_PATTERN = /\{\{([^{}]*)\}\}/g;

/**
 * Placeholder names inside `template` that are not in `COMMIT_MESSAGE_PARAMS`,
 * deduplicated in appearance order.
 */
export function unknownCommitMessageParams(template: string): string[] {
  const unknown: string[] = [];
  const seen = new Set<string>();
  for (const match of template.matchAll(PLACEHOLDER_PATTERN)) {
    const name = match[1] ?? "";
    if (!KNOWN_PARAMS.has(name) && !seen.has(name)) {
      seen.add(name);
      unknown.push(name);
    }
  }
  return unknown;
}

/**
 * Renders a commit message template with the four named variables.
 * `\n` escapes in `template` become real newlines; `relatedIntentSlugs`
 * renders comma-separated; an unknown `{{param}}` throws.
 */
export function renderCommitMessage(
  template: string,
  vars: CommitMessageVars,
): string {
  // Unescape `\n` in the template before substituting values so literal `\n`
  // inside a variable value is preserved verbatim.
  const unescaped = template.replace(/\\n/g, "\n");
  return unescaped.replace(PLACEHOLDER_PATTERN, (_match, name: string) => {
    switch (name) {
      case "taskSlug":
        return vars.taskSlug;
      case "taskShortDescription":
        return vars.taskShortDescription;
      case "shortAgenticDescriptionOfChanges":
        return vars.shortAgenticDescriptionOfChanges;
      case "relatedIntentSlugs":
        return vars.relatedIntentSlugs.join(", ");
      default:
        throw new Error(
          `unknown commit message template parameter "{{${name}}}"`,
        );
    }
  });
}
