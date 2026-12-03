/** Text normalisation shared by the kernel, prompts and lint checks. */

/** Whitespace collapsed to single spaces and trimmed: one line of prose. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** An error's message, or the value itself when it is not an Error. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A literal's text as a regular expression that matches it verbatim. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
