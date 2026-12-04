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

/** A store write declares the path, so a running turn's containment check ignores it. */
async function writeSkips(
  store: ArtifactStore,
  entries: readonly CicdSkipEntry[],
): Promise<void> {
  await store.writeFile(SKIP_FILE, `${JSON.stringify(entries, null, 2)}\n`);
}

/** Records one skip; a test already listed keeps its first cause and owner. */
export async function addSkip(
  store: ArtifactStore,
  entry: CicdSkipEntry,
): Promise<void> {
  const entries = readSkips(store.goalDir);
  const listed = new Set(entries.flatMap((existing) => existing.tests));
  const tests = entry.tests.filter((test) => !listed.has(test));
  if (tests.length === 0) return;
  await writeSkips(store, [...entries, { ...entry, tests }]);
}

/** Empties every entry the repair task owns; returns whether anything was cleared. */
export async function clearSkipsOf(
  store: ArtifactStore,
  repairSlug: string,
): Promise<boolean> {
  const entries = readSkips(store.goalDir);
  const kept = entries.filter((entry) => entry.repairSlug !== repairSlug);
  if (kept.length === entries.length) return false;
  await writeSkips(store, kept);
  return true;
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
