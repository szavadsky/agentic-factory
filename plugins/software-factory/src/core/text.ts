/** Text normalisation shared by the kernel, prompts and lint checks. */

/** Whitespace collapsed to single spaces and trimmed: one line of prose. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A literal's text as a regular expression that matches it verbatim. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
