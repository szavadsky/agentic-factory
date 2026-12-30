import fs from "node:fs";
import path from "node:path";
import { removeFileSync } from "../core/fs-retry.js";
import { commitAll } from "../core/git/commit.js";
import { git } from "../core/git/exec.js";
import { porcelainStatus } from "../core/git/status.js";
import { unifiedDiff } from "./intent-diff.js";
import { recordIntentRevert } from "./intent-revert.js";
import type { IntentTurn } from "./intent-settle-types.js";
import { repoRel } from "./intent-slugs.js";
import type { GoalPaths, KernelRuntime, RecordEnd } from "./types.js";

export const INTENT_FILE = "intent.md";

export function readFile(abs: string): string | null {
  try {
    return fs.readFileSync(abs, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Whether the central intent file or any linked file changed during the turn. */
export function intentChanged(turn: IntentTurn): boolean {
  return (
    readFile(turn.file) !== turn.before ||
    turn.linkedFiles.some((f) => readFile(f.abs) !== f.before)
  );
}

/** Checkout entries besides the edited file and the goal note. */
export async function foreignChanges(
  runtime: { paths: Pick<GoalPaths, "goalCheckout"> },
  turn: IntentTurn,
): Promise<string[]> {
  const entries = await porcelainStatus(runtime.paths.goalCheckout);
  const kept = new Set<string>(turn.dirtyBefore);
  if (turn.repoRel !== undefined) kept.add(turn.repoRel);
  for (const linked of turn.linkedFiles) kept.add(linked.rel);
  const noteRel = repoRel(runtime.paths.goalCheckout, turn.notePath);
  if (noteRel !== undefined) kept.add(noteRel);
  return entries.map((entry) => entry.path).filter((rel) => !kept.has(rel));
}

/** Puts a tracked path back to HEAD and removes the turn's untracked files. */
async function revertForeignChanges(
  runtime: KernelRuntime,
  rels: readonly string[],
): Promise<void> {
  if (rels.length === 0) return;
  const checkout = runtime.paths.goalCheckout;
  const entries = (await porcelainStatus(checkout)).filter((entry) =>
    rels.includes(entry.path),
  );
  const tracked = entries
    .filter((entry) => !entry.code.startsWith("??"))
    .map((entry) => entry.from ?? entry.path);
  if (tracked.length > 0)
    await git(checkout, ["checkout", "HEAD", "--", ...tracked]);
  for (const entry of entries) {
    if (!entry.code.startsWith("??")) continue;
    removeFileSync(path.join(checkout, entry.path));
  }
}

/** The repo-relative paths a turn may edit: the edited file and any linked intent files. */
export function editableRels(turn: IntentTurn): string {
  return [turn.rel, ...turn.linkedFiles.map((f) => f.rel)].join(", ");
}

/** Restores the edited, note and linked files and any foreign edit, and records the revert. */
async function restoreIntentTurn(
  runtime: KernelRuntime,
  turn: IntentTurn,
  outcome: { status?: string } | undefined,
  after: string | null,
  noteChanged: boolean,
  foreign: string[],
): Promise<RecordEnd> {
  const restored: string[] = [];
  if (after !== turn.before) {
    fs.writeFileSync(turn.file, turn.before, "utf8");
    restored.push(turn.rel);
  }
  if (noteChanged) {
    fs.writeFileSync(turn.notePath, turn.noteBefore, "utf8");
    restored.push(INTENT_FILE);
  }
  for (const f of turn.linkedFiles) {
    if (readFile(f.abs) !== f.before) {
      fs.writeFileSync(f.abs, f.before, "utf8");
      restored.push(f.rel);
    }
  }
  await revertForeignChanges(runtime, foreign);
  restored.push(...foreign);
  const rels = [...new Set(restored)].sort();
  if (rels.length === 0) return {};
  const reason =
    foreign.length > 0
      ? `the intent turn may edit only ${editableRels(turn)}`
      : noteChanged
        ? "the goal note is a pointer; leave it untouched"
        : `only a delivered outcome keeps its edit (status ${outcome?.status ?? "none"})`;
  await recordIntentRevert(runtime.store, {
    iteration: turn.iteration,
    slug: turn.slug,
    restored: rels,
    reason,
  });
  return {};
}

/** Computes the diffs and changed paths of a carried intent edit. */
function carriedIntentChanges(
  turn: IntentTurn,
  after: string | null,
): { diff: string; changedPaths: string[] } {
  const diffs: string[] = [];
  const changedPaths: string[] = [];
  if (after !== null && after !== turn.before) {
    diffs.push(unifiedDiff(turn.before, after, turn.rel));
    if (turn.repoRel !== undefined) changedPaths.push(turn.repoRel);
  }
  for (const f of turn.linkedFiles) {
    const cur = readFile(f.abs);
    if (cur !== f.before) {
      diffs.push(unifiedDiff(f.before, cur ?? "", f.rel));
      changedPaths.push(f.rel);
    }
  }
  return { diff: diffs.join("\n"), changedPaths };
}

/**
 * The clause that lands the pre-turn intent. A delivered outcome (and only
 * one) keeps the edit, records its diff and commits a repo source on the goal
 * branch; every other end restores both files and any foreign edit, so a
 * half-applied amendment never reaches the architect as fact.
 */
export async function settleIntent(
  runtime: KernelRuntime,
  turn: IntentTurn,
  outcome: { status?: string } | undefined,
): Promise<RecordEnd> {
  const after = readFile(turn.file);
  const noteChanged =
    turn.repoRel !== undefined && readFile(turn.notePath) !== turn.noteBefore;
  const foreign = await foreignChanges(runtime, turn);
  const carried =
    outcome?.status === "done" &&
    after !== null &&
    intentChanged(turn) &&
    !noteChanged &&
    foreign.length === 0;
  if (!carried) {
    return restoreIntentTurn(
      runtime,
      turn,
      outcome,
      after,
      noteChanged,
      foreign,
    );
  }
  const { diff, changedPaths } = carriedIntentChanges(turn, after);
  if (turn.repoRel === undefined) return { diff };
  const commit = await commitAll(
    runtime.repo,
    runtime.paths.goalCheckout,
    `factory: ${turn.label} intent change`,
    { paths: changedPaths },
  );
  return commit === null ? { diff } : { diff, commit };
}
