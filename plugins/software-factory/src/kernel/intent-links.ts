/**
 * Inline markdown link targets in intent text, read with code spans and
 * fenced blocks removed so a link mentioned in code is never followed.
 */

/** Clean one link target: optional `<...>`, leading `./`, and `#anchor` stripped. */
function normalizeLinkTarget(raw: string): string {
  let target = raw.trim();
  if (target.startsWith("<")) {
    const end = target.indexOf(">");
    target = (end === -1 ? target.slice(1) : target.slice(1, end)).trim();
  } else {
    target = target.split(/\s+/)[0] ?? "";
  }
  const hash = target.indexOf("#");
  if (hash !== -1) target = target.slice(0, hash);
  try {
    target = decodeURIComponent(target);
  } catch {
    // Keep the raw target when it is not valid percent-encoding.
  }
  return target.replace(/^(?:\.\/)+/, "");
}

/** `text` with inline code spans removed (spans replaced by spaces). */
function stripInlineCode(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text.charAt(i) !== "`") {
      out += text.charAt(i);
      i++;
      continue;
    }
    let openEnd = i;
    while (openEnd < text.length && text.charAt(openEnd) === "`") openEnd++;
    const runLen = openEnd - i;
    let closeStart = -1;
    let closeEnd = -1;
    let j = openEnd;
    while (j < text.length) {
      if (text.charAt(j) !== "`") {
        j++;
        continue;
      }
      let runEnd = j;
      while (runEnd < text.length && text.charAt(runEnd) === "`") runEnd++;
      if (runEnd - j === runLen) {
        closeStart = j;
        closeEnd = runEnd;
        break;
      }
      j = runEnd;
    }
    if (closeStart === -1) {
      out += text.slice(i, openEnd);
      i = openEnd;
      continue;
    }
    out += text.slice(i, closeEnd).replace(/[^\n]/g, " ");
    i = closeEnd;
  }
  return out;
}

/**
 * `md` with fenced code blocks and inline code spans removed.
 * Inline spans crossing lines are not recognized: each line is stripped
 * separately, because index entries are single-line.
 */
function stripCode(md: string): string {
  const kept: string[] = [];
  let fenceChar: string | undefined;
  let fenceLen = 0;
  for (const line of md.split("\n")) {
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceChar !== undefined) {
      const trimmed = line.trim();
      if (
        trimmed.length >= fenceLen &&
        trimmed.split("").every((ch) => ch === fenceChar)
      ) {
        fenceChar = undefined;
        fenceLen = 0;
      }
      continue;
    }
    if (fence !== null && fence[1] !== undefined) {
      fenceChar = fence[1][0];
      fenceLen = fence[1].length;
      continue;
    }
    kept.push(line);
  }
  return kept.map(stripInlineCode).join("\n");
}

/** Inline markdown link target inside parentheses. */
const LINK = /\]\(([^)\n]*)\)/g;

/**
 * The targets of inline markdown links `](...)` in `md`, in order and deduped.
 * Only relative `.md` targets are kept: schemes, protocol-relative or
 * root-relative paths, and pure anchors are ignored.
 */
export function intentLinkTargets(md: string): string[] {
  const targets: string[] = [];
  const seen = new Set<string>();
  for (const match of stripCode(md).matchAll(LINK)) {
    const target = normalizeLinkTarget(match[1] ?? "");
    if (target === "" || !target.endsWith(".md")) continue;
    if (target.startsWith("/")) continue;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) continue;
    if (seen.has(target)) continue;
    seen.add(target);
    targets.push(target);
  }
  return targets;
}
