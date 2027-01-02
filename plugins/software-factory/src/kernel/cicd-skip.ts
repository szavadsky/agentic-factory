/**
 * The goal's CI/CD skip list: test files an unblock turn disabled, each with
 * its cause and the repair task that owns bringing them back. The file lives in
 * the goal directory so every task worktree's gates read the same list through
 * `FACTORY_SKIP_TESTS_PATH`; the test runner leaves the listed files out.
 */
import fs from "node:fs";
import path from "node:path";
import { isENOENT } from "../core/fs.js";
import type { CicdSkipEntry } from "./cicd-repair-types.js";
import type { ArtifactStore } from "./types.js";

/** Env var that names the skip list for a gate's test runner. */
export const SKIP_TESTS_ENV = "FACTORY_SKIP_TESTS_PATH";

/** Env var naming the repair task whose own entries a gate run ignores: the repair must pass with its tests back on. */
export const SKIP_EXCEPT_ENV = "FACTORY_SKIP_TESTS_EXCEPT";

const SKIP_FILE = "cicd-skip.json";

export function skipListPath(goalDir: string): string {
  return path.join(goalDir, SKIP_FILE);
}

export function readSkips(goalDir: string): CicdSkipEntry[] {
  try {
    return JSON.parse(
      fs.readFileSync(skipListPath(goalDir), "utf8"),
    ) as CicdSkipEntry[];
  } catch (error) {
    if (isENOENT(error)) return [];
    throw error;
  }
}

/** Writes the updated skip entries to the goal's skip list file. */
async function writeSkips(
  store: ArtifactStore,
  entries: readonly CicdSkipEntry[],
): Promise<void> {
  await store.writeFile(SKIP_FILE, `${JSON.stringify(entries, null, 2)}\n`);
}

/**
 * Records one skip; a test already listed for the same repo keeps its first
 * cause and owner, unless `isOwnerClosed` says that owner is closed — then
 * the new entry re-owns the test and the closed owner's copy is dropped.
 */
export async function addSkip(
  store: ArtifactStore,
  entry: CicdSkipEntry,
  opts?: { isOwnerClosed?: (ownerSlug: string) => boolean },
): Promise<void> {
  const skipKey = (repo: string | undefined, test: string): string =>
    `${repo ?? ""}\u0000${test}`;
  let entries = readSkips(store.goalDir);
  let reclaimed = false;
  const isOwnerClosed = opts?.isOwnerClosed;
  if (isOwnerClosed) {
    const wanted = new Set(
      entry.tests.map((test) => skipKey(entry.repo, test)),
    );
    const kept: CicdSkipEntry[] = [];
    for (const existing of entries) {
      if (!isOwnerClosed(existing.repairSlug)) {
        kept.push(existing);
        continue;
      }
      const remaining = existing.tests.filter(
        (test) => !wanted.has(skipKey(existing.repo, test)),
      );
      if (remaining.length !== existing.tests.length) reclaimed = true;
      if (remaining.length > 0) kept.push({ ...existing, tests: remaining });
      else reclaimed = true;
    }
    entries = kept;
  }
  const listed = new Set(
    entries.flatMap((existing) =>
      existing.tests.map((test) => skipKey(existing.repo, test)),
    ),
  );
  const tests = entry.tests.filter(
    (test) => !listed.has(skipKey(entry.repo, test)),
  );
  if (tests.length === 0) {
    if (reclaimed) await writeSkips(store, entries);
    return;
  }
  await writeSkips(store, [...entries, { ...entry, tests }]);
}

/**
 * Drops every entry matching `shouldDrop` from the skip list. Returns
 * whether anything was dropped.
 */
async function dropSkips(
  store: ArtifactStore,
  shouldDrop: (entry: CicdSkipEntry) => boolean,
): Promise<boolean> {
  const entries = readSkips(store.goalDir);
  const kept = entries.filter((entry) => !shouldDrop(entry));
  if (kept.length === entries.length) return false;
  await writeSkips(store, kept);
  return true;
}

/**
 * Empties every entry the repair task owns, except entries requested after
 * the owner merged — those stay. Returns whether anything was cleared.
 */
export async function clearSkipsOf(
  store: ArtifactStore,
  repairSlug: string,
): Promise<boolean> {
  return dropSkips(
    store,
    (entry) => entry.repairSlug === repairSlug && !entry.requestedAfterMerge,
  );
}

/**
 * Empties every entry the repair task owns, including entries requested
 * after the owner merged. Returns whether anything was cleared.
 */
export async function clearAllSkipsOf(
  store: ArtifactStore,
  repairSlug: string,
): Promise<boolean> {
  return dropSkips(store, (entry) => entry.repairSlug === repairSlug);
}

/**
 * Moves every matching entry to `newOwner`, keeping tests and cause;
 * returns the moved entries in their new form.
 */
export async function transferSkipsOwner(
  store: ArtifactStore,
  shouldTransfer: (entry: CicdSkipEntry) => boolean,
  newOwner: string,
): Promise<CicdSkipEntry[]> {
  const entries = readSkips(store.goalDir);
  const moved: CicdSkipEntry[] = [];
  const next = entries.map((entry) => {
    if (!shouldTransfer(entry)) return entry;
    const transferred = { ...entry, repairSlug: newOwner };
    moved.push(transferred);
    return transferred;
  });
  if (moved.length > 0) await writeSkips(store, next);
  return moved;
}

/**
 * The test files a gate run leaves out, read from the skip list `env` names
 * without the entries of the repair task it is running for.
 */
export function skippedTestFiles(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const skipPath = env[SKIP_TESTS_ENV];
  if (!skipPath) return [];
  let entries: CicdSkipEntry[];
  try {
    entries = JSON.parse(fs.readFileSync(skipPath, "utf8")) as CicdSkipEntry[];
  } catch (error) {
    if (isENOENT(error)) return [];
    throw error;
  }
  const owner = env[SKIP_EXCEPT_ENV];
  return entries
    .filter((entry) => entry.repairSlug !== owner)
    .flatMap((entry) => entry.tests);
}
