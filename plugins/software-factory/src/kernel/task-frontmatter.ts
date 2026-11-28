/**
 * A task file split at its leading `---` fences: the YAML between them on
 * 0-based line `line`, and the Markdown body after the closing fence.
 * Undefined when the fences are missing.
 */
export function splitTaskFrontmatter(
  text: string,
): { yaml: string; line: number; body: string } | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) return undefined;
  return { yaml: match[1] ?? "", line: 1, body: match[2] ?? "" };
}
