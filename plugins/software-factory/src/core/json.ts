/**
 * JSON-lines parsing shared by the harness transcript, probe, usage and
 * bootstrap-log readers. One line at a time, so live-fed streams (`feedLine`)
 * never have to buffer a whole batch before a frame is handled.
 */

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
