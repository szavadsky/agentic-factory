/**
 * JSON-lines parsing and plain-object guard shared across core, harness and
 * kernel. One line at a time, so live-fed streams (`feedLine`) never have to
 * buffer a whole batch before a frame is handled.
 */

/** True for non-null, non-array objects (plain JSON/YAML mappings). */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * One JSON-lines line as its value: a blank or malformed (`SyntaxError`) line
 * is `undefined`, never a throw; any other error still propagates.
 */
export function parseJsonLine(line: string): unknown | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    throw err;
  }
}

/** Every parseable line of `text`, in order, over {@link parseJsonLine}. */
export function parseJsonLines(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split("\n")) {
    const parsed = parseJsonLine(line);
    if (parsed !== undefined) out.push(parsed);
  }
  return out;
}
