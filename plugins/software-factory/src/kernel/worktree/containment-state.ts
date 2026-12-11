/** Snapshotting the worktree and the artifact tree for containment. */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type StatusEntry, branchStatus } from "../../core/git/status.js";
import type {
  Cause,
  ContainmentConfig,
  KernelRuntime,
  StepRecord,
} from "../types.js";
import { makeCause } from "../cause.js";
import { compileContainmentIgnore } from "./containment-ignore.js";
import {
  isRecordOwnerLive,
  type RecordLivenessContext,
} from "../record-ownership.js";
import type { WorktreeState } from "./types.js";

/**
 * Porcelain entries outside the artifact root. A same-repo artifact commit
 * changes the main checkout's HEAD and dirty set; both are the store's writes,
 * not the operator's, so containment compares only what lies outside the store.
 * A rename stays visible because its line names a pair, not one artifact path.
 */
export function statusOutsideArtifacts(
  entries: readonly StatusEntry[],
  repoRoot: string,
  artifactRoot: string,
): readonly StatusEntry[] {
  const rel = path.relative(repoRoot, artifactRoot).split(path.sep).join("/");
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel))
    return entries;
  const inside = (file: string) => file === rel || file.startsWith(`${rel}/`);
  return entries.filter(
    (entry) => entry.from !== undefined || !inside(entry.path),
  );
}

export async function worktreeState(dir: string): Promise<WorktreeState> {
  // `normal` keeps the old collapsed untracked-directory shape while `-z`
  // avoids C-quoting paths with spaces or quotes.
  const status = await branchStatus(dir);
  if (status === undefined) return { branch: "", head: "", entries: [] };
  return {
    branch: status.branch,
    head: status.head,
    entries: status.entries,
  };
}

/** Directory entries, or undefined when the directory vanished. */
function readEntries(abs: string): fs.Dirent[] | undefined {
  try {
    return fs.readdirSync(abs, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** A file's hash, or undefined when another writer removed it. */
function fileHashOrUndefined(abs: string): string | undefined {
  try {
    return createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
  } catch (err) {
    // Another writer may remove a file between readdir and read.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

function walkTree(
  abs: string,
  rel: string,
  files: Map<string, string>,
  shouldSkip: (childRel: string, name: string, isDir: boolean) => boolean,
  includeDirs: boolean,
): void {
  const entries = readEntries(abs);
  if (!entries) return;
  for (const entry of entries) {
    const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
    const isDir = entry.isDirectory();
    if (shouldSkip(childRel, entry.name, isDir)) continue;
    const childAbs = path.join(abs, entry.name);
    if (isDir) {
      if (includeDirs) files.set(childRel, "dir");
      walkTree(childAbs, childRel, files, shouldSkip, includeDirs);
    } else if (entry.isFile()) {
      const hash = fileHashOrUndefined(childAbs);
      if (hash !== undefined) files.set(childRel, hash);
    }
  }
}

/**
 * Hashes of the combined parent's files outside its repo worktrees. A
 * multi-repo task's gate cwd is that parent, so a write beside the worktrees is
 * outside every tree the turn may change.
 */
export function outsideWorktreesState(
  combined: string,
  worktrees: readonly string[],
  containment?: ContainmentConfig,
): Map<string, string> {
  // Exclude each worktree by its path relative to the combined parent,
  // so a nested worktree (`a/b/app`) is skipped whole, not just a direct
  // child whose basename matches.
  const ignored = new Set(
    worktrees
      .map((worktree) =>
        path.relative(combined, worktree).split(path.sep).join("/"),
      )
      .filter((rel) => rel !== "" && !rel.startsWith("../") && rel !== ".."),
  );
  const worktreeAncestors = new Set<string>();
  for (const rel of ignored) {
    let parent = path.posix.dirname(rel);
    while (parent !== "." && parent !== "") {
      worktreeAncestors.add(parent);
      parent = path.posix.dirname(parent);
    }
  }
  const matchesIgnore = compileContainmentIgnore(containment);
  const files = new Map<string, string>();
  walkTree(
    combined,
    "",
    files,
    (childRel, name, isDir) =>
      ignored.has(childRel) ||
      (!worktreeAncestors.has(childRel) &&
        matchesIgnore(childRel, name, isDir)),
    true,
  );
  return files;
}

/** The goal-checkout paths a record active at `at` declared it writes. */
export function checkoutWritesAt(
  records: readonly StepRecord[],
  at: string,
): Set<string> {
  const paths = new Set<string>();
  for (const record of records) {
    if (record.startedAt > at) continue;
    if (record.endedAt !== undefined && record.endedAt < at) continue;
    for (const rel of record.checkoutWrites ?? []) paths.add(rel);
  }
  return paths;
}

/**
 * The goal-checkout paths a record still open now declared it writes. The
 * intent turn records its repo source before it starts, so a task settling
 * beside it does not read that source's edit or commit as its own; once the
 * record closes, its commit is on the record and its path is not exempt.
 */
export function openCheckoutWrites(
  records: readonly StepRecord[],
  now: string,
  liveness?: RecordLivenessContext,
): Set<string> {
  const paths = new Set<string>();
  for (const record of records) {
    if (record.endedAt !== undefined || record.startedAt > now) continue;
    if (liveness !== undefined && !isRecordOwnerLive(record, liveness))
      continue;
    for (const rel of record.checkoutWrites ?? []) paths.add(rel);
  }
  return paths;
}

/**
 * Porcelain entries without entries whose exact path is an explained write.
 * A rename is not exempt: its entry names a pair, not the declared path.
 */
export function statusWithoutPaths(
  entries: readonly StatusEntry[],
  exempt: ReadonlySet<string>,
): readonly StatusEntry[] {
  if (exempt.size === 0) return entries;
  return entries.filter(
    (entry) => entry.from !== undefined || !exempt.has(entry.path),
  );
}

export function summarizePaths(paths: readonly string[]): string {
  const shown = paths.slice(0, 5).join(", ");
  return paths.length > 5 ? `${shown} and ${paths.length - 5} more` : shown;
}

/** An outside change the task did not make: a visible record, never a park. */
export async function appendContainmentIncident(
  runtime: KernelRuntime,
  taskWorktree: string,
  records: readonly StepRecord[] | undefined,
  cause: Cause,
  taskSlug?: string,
): Promise<void> {
  const slug = taskSlug ?? path.basename(taskWorktree);
  const all = records ?? (await runtime.store.listRecords());
  const own = all.filter((r) => r.slug === slug);
  const latest = own.at(-1);
  const iteration =
    latest?.iteration ?? all.reduce((max, r) => Math.max(max, r.iteration), 0);
  await runtime.store.appendRecord(
    {
      iteration,
      step: "containment",
      round: latest?.round ?? 1,
      actor: "script",
      slug,
    },
    { ok: true, cause },
  );
}

/** An outside ref move noted for the operator, charged to no task. */
export async function appendOutsideChangeNote(
  runtime: KernelRuntime,
  detail: string,
  iteration: number,
): Promise<void> {
  await runtime.store.appendRecord(
    {
      iteration,
      step: "containment",
      round: 1,
      actor: "script",
    },
    { ok: true, cause: makeCause("outside-change", detail) },
  );
}
