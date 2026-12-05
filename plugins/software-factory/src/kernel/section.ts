/** Flat `##`-section extraction shared by the kernel summary readers. */

/**
 * The body lines of `heading`'s flat `## ` section: the lines after the
 * heading up to the next `## ` heading or the end of text. Undefined when the
 * heading is absent. The heading match and the end rule ignore surrounding
 * whitespace and CRLF; deeper `###` headings stay inside the section.
 */
export function extractSection(
  text: string,
  heading: string,
): string[] | undefined {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start < 0) return undefined;
  const end = lines.findIndex(
    (line, index) => index > start && line.trim().startsWith("## "),
  );
  return lines.slice(start + 1, end < 0 ? lines.length : end);
}
