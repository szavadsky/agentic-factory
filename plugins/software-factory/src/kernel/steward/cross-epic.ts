/** Goal-wide routing of a base conflict from the goal branch's merge history. */

import { git } from "../../core/git/exec.js";
import type { derive } from "../derive.js";
import type { KernelRuntime, StepRecord, TaskFile } from "../types.js";
import { taskBranchName } from "../worktree.js";
import type { StewardCandidate } from "./types.js";

/** Maps every recorded landing commit SHA (per repo ref move and primary commit) to its task slug. */
function buildLandedByCommit(
  records: readonly StepRecord[],
): ReadonlyMap<string, string> {
  const byCommit = new Map<string, string>();
  for (const record of records) {
    if (record.step !== "merge" || record.ok !== true || !record.slug) continue;
    if (record.commit) byCommit.set(record.commit, record.slug);
    for (const move of record.refMoves ?? []) {
      byCommit.set(move.to, record.slug);
    }
  }
  return byCommit;
}

/**
 * Whether a base-conflict candidate's paths were changed, between its merge
 * base with the goal head and the head, by a landing of another epic's task or
 * of a goal-level task. Landings are identified by their recorded merge commit
 * SHAs (covering templated commit messages) with fallback to the default
 * `factory: merge <slug>` subject. Every goal repo is read: a landing in any
 * of them that touched a listed path makes the conflict cross-epic, and a repo
 * without the candidate's task branch is skipped. A landing whose task file is
 * missing or quarantined has no epic to compare, so it counts as goal-level:
 * the conflict is the goal's, never one epic consult's. Landings of the
 * candidate's own epic stay epic-scoped.
 */
export async function baseConflictsOnOtherEpicWork(
  runtime: KernelRuntime,
  tasks: readonly TaskFile[],
  state: ReturnType<typeof derive>,
  candidates: readonly StewardCandidate[],
): Promise<boolean> {
  const epicOf = new Map(tasks.map((task) => [task.slug, task.epic]));
  let landedByCommit: ReadonlyMap<string, string> | undefined;
  for (const candidate of candidates) {
    const cause = state.tasks[candidate.slug]?.cause;
    if (cause?.kind !== "base-conflict") continue;
    const conflictPaths = cause.detail.split(", ").filter((p) => p !== "");
    if (conflictPaths.length === 0) continue;
    landedByCommit ??= buildLandedByCommit(await runtime.store.listRecords());
    const attributed = await anyRepoAttributes(
      runtime.repoPaths,
      taskBranchName(runtime, candidate.slug),
      candidate.slug,
      conflictPaths,
      epicOf,
      landedByCommit,
    );
    if (attributed) return true;
  }
  return false;
}

/** Whether any goal repo's merge history attributes the paths to another epic. */
async function anyRepoAttributes(
  repos: KernelRuntime["repoPaths"],
  branch: string,
  slug: string,
  conflictPaths: readonly string[],
  epicOf: ReadonlyMap<string, string | undefined>,
  landedByCommit: ReadonlyMap<string, string>,
): Promise<boolean> {
  for (const repo of repos) {
    const base = await git(
      repo.repoRoot,
      ["merge-base", repo.integrationBranch, branch],
      {
        allowFail: true,
      },
    );
    if (base.code !== 0) continue;
    const log = await git(repo.repoRoot, [
      "log",
      "--format=%x01%H%x02%s",
      "--name-only",
      `${base.stdout.trim()}..${repo.integrationBranch}`,
      "--",
      ...conflictPaths.map((p) => `:(literal)${p}`),
    ]);
    if (logAttributes(log.stdout, slug, epicOf, landedByCommit)) return true;
  }
  return false;
}

function landedSlugForHeader(
  header: string,
  landedByCommit: ReadonlyMap<string, string>,
): string | undefined {
  const sep = header.indexOf("\x02");
  const sha = sep === -1 ? "" : header.slice(0, sep);
  const subject = sep === -1 ? header : header.slice(sep + 1);
  return landedByCommit.get(sha) ?? /^factory: merge (.+)$/.exec(subject)?.[1];
}

/** Git lists a commit only when it changed one of the pathspecs. */
function logAttributes(
  log: string,
  slug: string,
  epicOf: ReadonlyMap<string, string | undefined>,
  landedByCommit: ReadonlyMap<string, string>,
): boolean {
  for (const entry of log.split("\x01").slice(1)) {
    const header = entry.split("\n", 1)[0] ?? "";
    const landed = landedSlugForHeader(header, landedByCommit);
    if (landed === undefined || landed === slug) continue;
    if (crossesEpic(landed, slug, epicOf)) return true;
  }
  return false;
}

/** A landing with no task file is unattributable, so it counts as goal-level. */
function crossesEpic(
  landed: string,
  slug: string,
  epicOf: ReadonlyMap<string, string | undefined>,
): boolean {
  return !epicOf.has(landed) || epicOf.get(landed) !== epicOf.get(slug);
}
