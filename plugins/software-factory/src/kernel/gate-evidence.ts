/** Evidence identity helpers shared by every gate comparison. */

import { tmpdir } from "node:os";

import { escapeRegExp } from "../core/text.js";
import { fileUriToPath, isWindowsPath } from "../core/checks/paths.js";

const FILE_URL = /file:\/\/[^\s'"()<>]+/gi;

function normaliseFileUrls(line: string): string {
  return line.replace(FILE_URL, (match) => fileUriToPath(match) ?? match);
}

/** Every spelling of a root the gate shell may print: native, slash and MSYS forms. */
function rootVariants(prefix: string): Set<string> {
  const variants = new Set([prefix]);
  if (prefix.includes("\\")) variants.add(prefix.replaceAll("\\", "/"));
  if (/^[A-Za-z]:/.test(prefix) && prefix.includes("/"))
    variants.add(prefix.replaceAll("/", "\\"));
  if (prefix.startsWith("//") && !prefix.includes("\\"))
    variants.add(prefix.replaceAll("/", "\\"));
  // A Windows gate shell prints MSYS paths while recorded roots are Windows
  // paths, so without these variants the same failure mints a new identity
  // per root (gate-findings adjudication false-new).
  if (/^[A-Za-z]:[\\/]/.test(prefix) || /^[A-Za-z]:$/.test(prefix)) {
    const slashPrefix = prefix.replaceAll("\\", "/");
    // Drive-mount form: `C:/wt` is printed by Git-Bash as `/c/wt`.
    variants.add(
      `/${slashPrefix.charAt(0).toLowerCase()}${slashPrefix.slice(2)}`,
    );
    // A cwd under the temp dir is printed by Git sh `pwd` as `/tmp/...`,
    // with the remainder below the temp dir preserved.
    for (const tempSlash of tempRootSlash()) {
      const rest = msysTempRest(slashPrefix, tempSlash);
      if (rest !== undefined) variants.add(`/tmp${rest}`);
    }
  }
  return variants;
}

/** The temp dirs whose MSYS spelling Git sh prints as `/tmp`. */
function tempRootSlash(): string[] {
  const raw = [
    process.env.TMPDIR || process.env.TEMP || process.env.TMP,
    process.env.TEMP,
    process.env.TMP,
    tmpdir(),
  ];
  const out: string[] = [];
  for (const tempRaw of raw) {
    if (!tempRaw) continue;
    const tempSlash = tempRaw.replaceAll("\\", "/").replace(/\/+$/, "");
    if (tempSlash) out.push(tempSlash);
  }
  return out;
}

/** The remainder below a temp dir, when the root sits under one. */
function msysTempRest(
  slashPrefix: string,
  tempSlash: string,
): string | undefined {
  const head = slashPrefix.slice(0, tempSlash.length);
  if (head.toLowerCase() !== tempSlash.toLowerCase()) return undefined;
  const rest = slashPrefix.slice(tempSlash.length);
  return rest === "" || rest.startsWith("/") ? rest : undefined;
}

/**
 * The task worktree, the baseline scratch worktree, the gate export temp dir
 * and every declared gate scratch all print absolute paths with a different
 * prefix, so a failure seen from one root must not look new from another.
 * Replacing only the roots its caller knows keeps the directories below the
 * root, so two failures that differ only there stay distinct. Paths outside
 * every known root are left as printed: preserving their directories keeps
 * operator-facing display lossless and stops unrelated paths sharing a
 * basename from colliding in identity. Producers must carry every root they
 * create.
 */
export function normaliseRoots(line: string, roots: readonly string[]): string {
  // Ends in a word character so later root patterns cannot re-match inside an
  // already-normalised path.
  const rootToken = "\u0000root";
  // Already-normalised output is stored capped, so the signature reader meets
  // `<root>` again: protect it from root replacement.
  let normalised = normaliseFileUrls(line.replaceAll("<root>", rootToken));
  for (const root of [...roots].sort((a, b) => b.length - a.length)) {
    const prefix = root.replace(/[\\/]+$/, "");
    if (!prefix) continue;
    for (const variant of rootVariants(prefix)) {
      const flags = isWindowsPath(variant) ? "gi" : "g";
      const pattern = new RegExp(
        `(?<![\\w./\\\\-])${escapeRegExp(variant)}(?=[\\\\/]|$)`,
        flags,
      );
      normalised = normalised.replace(pattern, rootToken);
    }
  }
  const rootPath = new RegExp(`${escapeRegExp(rootToken)}([^\\s:'"()]*)`, "g");
  return normalised
    .replace(
      rootPath,
      (_, rest: string) => `${rootToken}${rest.replaceAll("\\", "/")}`,
    )
    .replaceAll(rootToken, "<root>");
}
