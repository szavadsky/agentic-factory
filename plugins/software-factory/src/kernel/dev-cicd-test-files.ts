/** Worktree-relative test files a concern or pipeline summary names. */

import fs from "node:fs";
import path from "node:path";
import type { OpenDevCicdConcern } from "./types.js";

/** A test file path as agents name it in a concern or pipeline summary. */
const TEST_FILE = /[A-Za-z0-9_./@-]+\.test\.[cm]?[jt]sx?/g;

function resolveWorktreeTestFile(
  candidate: string,
  worktree: string,
): string | undefined {
  const absolute = path.isAbsolute(candidate)
    ? path.resolve(candidate)
    : path.resolve(worktree, candidate);
  const relative = path.relative(worktree, absolute);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
    return undefined;
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile())
    return undefined;
  return relative.split(path.sep).join("/");
}

/**
 * Existing worktree-relative test files mentioned in `texts` or `explicitPaths`,
 * in first-seen order. Missing files and paths outside `worktree` are ignored.
 */
export function worktreeTestFiles(
  texts: readonly string[],
  worktree: string,
  explicitPaths: readonly string[] = [],
): string[] {
  const files = new Set<string>();
  const addIfPresent = (candidate: string) => {
    const resolved = resolveWorktreeTestFile(candidate, worktree);
    if (resolved) files.add(resolved);
  };
  for (const text of texts) {
    for (const match of text.matchAll(TEST_FILE)) {
      addIfPresent(match[0]);
    }
  }
  for (const candidate of explicitPaths) {
    addIfPresent(candidate);
  }
  return [...files];
}

/**
 * Test files the concern names, worktree-relative, in first-seen order. A named
 * file that is absent from this worktree is ignored: a stale path cannot be
 * re-run and the full suite remains the honest fallback.
 */
export function namedTestFiles(
  concern: OpenDevCicdConcern,
  worktree: string,
): string[] {
  return worktreeTestFiles([concern.summary, concern.evidence ?? ""], worktree);
}
