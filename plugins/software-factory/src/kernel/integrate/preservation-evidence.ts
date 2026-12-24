/**
 * Complete git inventory evidence for the preservation checks: tree and
 * rename listings are consumed whole or the check stops unresolved, so
 * the bounded display capture can never pass for the inventory.
 */

import { git } from "../../core/git/exec.js";
import type { GitResult } from "../../core/git/types.js";

/**
 * Preservation evidence could not be read completely (dropped capture
 * bytes, a broken record, or a git failure); the check stops unresolved
 * on it and no caller may treat the diff as preserved.
 */
export class IncompleteGitEvidenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncompleteGitEvidenceError";
  }
}

/**
 * Capture ceiling for inventory spawns; the bounded display capture
 * (1 MiB ring) must never double as the inventory, so inventory calls
 * request a ceiling no real listing reaches and check
 * `outputDroppedBytes`; memory follows the actual listing size, and
 * output past the ceiling still stops the check unresolved instead of
 * judging a truncated listing.
 */
export const COMPLETE_GIT_OUTPUT_BYTES = Number.MAX_SAFE_INTEGER;

/** First non-empty stderr line, trimmed and truncated, for an error detail. */
function evidenceDetail(res: GitResult): string {
  const line = res.stderr
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  return line ? line.slice(0, 300) : `exit ${res.code} with no stderr`;
}

/**
 * Run an inventory git command completely, throwing
 * `IncompleteGitEvidenceError` on dropped output or a nonzero exit.
 */
export async function inventoryGit(
  repoRoot: string,
  args: string[],
  label: string,
): Promise<string> {
  const res = await git(repoRoot, args, {
    allowFail: true,
    maxOutputBytes: COMPLETE_GIT_OUTPUT_BYTES,
  });
  const dropped = res.outputDroppedBytes ?? 0;
  if (dropped > 0) {
    throw new IncompleteGitEvidenceError(
      `${label} output dropped ${dropped} bytes; inventory incomplete`,
    );
  }
  if (res.code !== 0) {
    throw new IncompleteGitEvidenceError(
      `${label} failed (exit ${res.code}): ${evidenceDetail(res)}`,
    );
  }
  return res.stdout;
}

/**
 * Path to mode and blob OID for every entry of one tree (`git ls-tree -r -z`).
 * Incomplete or broken evidence throws `IncompleteGitEvidenceError`.
 */
export async function treeEntries(
  repoRoot: string,
  tree: string,
): Promise<Map<string, string>> {
  const label = `git ls-tree -r -z ${tree}`;
  const stdout = await inventoryGit(
    repoRoot,
    ["ls-tree", "-r", "-z", tree],
    label,
  );
  const brokenRecord = (record: string): IncompleteGitEvidenceError =>
    new IncompleteGitEvidenceError(
      `${label} broken record: ${record.slice(0, 120)}`,
    );
  if (stdout !== "" && !stdout.endsWith("\0")) {
    const last = stdout.split("\0").at(-1) ?? stdout;
    throw new IncompleteGitEvidenceError(
      `${label} truncated record: ${last.slice(0, 120)}`,
    );
  }
  const entries = new Map<string, string>();
  for (const entry of stdout.split("\0")) {
    if (!entry) continue;
    const match =
      /^([0-7]{6}) (blob|commit) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(entry);
    if (!match) throw brokenRecord(entry);
    const [, mode, , oid, path] = match;
    if (!mode || !oid || !path) throw brokenRecord(entry);
    if (entries.has(path)) throw brokenRecord(entry);
    entries.set(path, `${mode} ${oid}`);
  }
  return entries;
}

/**
 * Token at `index`, throwing a broken-record `IncompleteGitEvidenceError`
 * naming `record` when it is missing or empty.
 */
function tokenAt(
  tokens: string[],
  index: number,
  label: string,
  record: string,
): string {
  const token = tokens[index];
  if (!token) {
    throw new IncompleteGitEvidenceError(
      `${label} broken record: ${record.slice(0, 120)}`,
    );
  }
  return token;
}

/**
 * Rename map old to new for a tree diff (`git diff --name-status -M -z`).
 * Incomplete or broken evidence throws `IncompleteGitEvidenceError`.
 */
export async function renames(
  repoRoot: string,
  from: string,
  to: string,
): Promise<Map<string, string>> {
  const label = `git diff --name-status -M -z ${from} ${to}`;
  const stdout = await inventoryGit(
    repoRoot,
    ["diff", "--name-status", "-M", "-z", from, to],
    label,
  );
  const brokenRecord = (record: string): IncompleteGitEvidenceError =>
    new IncompleteGitEvidenceError(
      `${label} broken record: ${record.slice(0, 120)}`,
    );
  const tokens = stdout.split("\0");
  const map = new Map<string, string>();
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i]!;
    if (!status) {
      if (i === tokens.length - 1) continue;
      throw brokenRecord(status);
    }
    if (!/^[A-Z][0-9]*$/.test(status)) throw brokenRecord(status);
    if (status.startsWith("R")) {
      const oldPath = tokenAt(tokens, i + 1, label, status);
      const newPath = tokenAt(tokens, i + 2, label, status);
      if (map.has(oldPath)) throw brokenRecord(oldPath);
      map.set(oldPath, newPath);
      i += 2;
    } else {
      tokenAt(tokens, i + 1, label, status);
      i += 1;
    }
  }
  return map;
}

/**
 * The common ancestor of `a` and `b`, or null when the histories share
 * none (`git merge-base` exits 1 with empty output). Any other outcome —
 * dropped capture bytes, a git failure exit, or a non-OID line — throws
 * `IncompleteGitEvidenceError` so a git error can never read as
 * "no base, nothing dropped".
 */
export async function commonAncestor(
  repoRoot: string,
  a: string,
  b: string,
): Promise<string | null> {
  const label = `git merge-base ${a} ${b}`;
  const res = await git(repoRoot, ["merge-base", a, b], {
    allowFail: true,
    maxOutputBytes: COMPLETE_GIT_OUTPUT_BYTES,
  });
  const dropped = res.outputDroppedBytes ?? 0;
  if (dropped > 0) {
    throw new IncompleteGitEvidenceError(
      `${label} output dropped ${dropped} bytes; inventory incomplete`,
    );
  }
  const oid = res.stdout.trim();
  if (res.code === 0 && /^[0-9a-f]{40,64}$/.test(oid)) return oid;
  if (res.code === 1 && oid === "") return null;
  throw new IncompleteGitEvidenceError(
    `${label} failed (exit ${res.code}): ${evidenceDetail(res)}`,
  );
}
