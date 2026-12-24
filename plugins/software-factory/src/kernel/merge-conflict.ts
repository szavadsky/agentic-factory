import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isAncestor, stageAll } from "../core/git/commit.js";
import { git } from "../core/git/exec.js";
import {
  hasConflictMarkers,
  unmergedFiles,
  WorktreeConflictError,
} from "../core/git/merge.js";
import { porcelainStatus } from "../core/git/status.js";
import { errorMessage } from "../core/text.js";
import {
  formatBaseGates,
  recordedBaseGates,
  withUnrunGates,
} from "./baseline.js";
import { makeCause } from "./cause.js";
import { gateCommandsText, resolveGates } from "./infra.js";
import type {
  ConflictSnapshot,
  ResolvePreparation,
  ResolveTarget,
} from "./merge-conflict-types.js";
import { repoWorktreesText } from "./prompt-worktrees.js";
import { defineLazyPromptVar, type PromptLibrary } from "./prompts.js";
import { commitTaskRepos } from "./flow-commit.js";
import { gateScratchDirs } from "./gate-command.js";
import { scriptMeta } from "./record.js";
import type {
  GoalPaths,
  KernelRuntime,
  RecordEnd,
  StepRecord,
  TaskTreeRepo,
} from "./types.js";
import { taskSlugForWorktree } from "./worktree/names.js";
import {
  headSha,
  integrationHead,
  mergeRef,
  repoFor,
  taskRepoWorktrees,
  taskTreeTuple,
} from "./worktree.js";

export type {
  ConflictSnapshot,
  ResolveTarget,
} from "./merge-conflict-types.js";

/**
 * The one resolve ask for a task branch that conflicts with the integration
 * head. The continuation first turn carries it when a `base:` merge conflicts,
 * so a reword stays one edit.
 */
export function mergeConflictAsk(
  prompts: PromptLibrary,
  head: string,
  paths: string[],
): string {
  const named = paths.join(", ") || "git reported no unmerged paths";
  return prompts
    .child({ integration_head: head.slice(0, 10), conflicts: named })
    .render("merge-conflict")
    .trim();
}
export async function mergeHeadSha(cwd: string): Promise<string | null> {
  const res = await git(
    cwd,
    ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
    {
      allowFail: true,
    },
  );
  if (res.code !== 0) return null;
  const sha = res.stdout.trim();
  return sha ? sha : null;
}

/** Aborts a merge left in flight; no-op when there is none. */
export async function abortMerge(cwd: string): Promise<void> {
  await git(cwd, ["merge", "--abort"], { allowFail: true });
}

/** One line per merge a resolve turn settles, naming its repo, worktree, branch, head and conflicts. */
function resolveTargetsText(targets: readonly ResolveTarget[]): string {
  return targets
    .map((target) => {
      const conflicts =
        target.conflicts.length > 0
          ? target.conflicts.map((file) => `\`${file}\``).join(", ")
          : "git reported no unmerged paths";
      const repo = target.repo
        ? `repo \`${target.repo}\` (repo root \`${target.repoRoot}\`): `
        : "";
      return `- ${repo}worktree \`${target.worktree}\`, branch \`${target.branch}\`, merge head \`${target.head}\`, conflicts: ${conflicts}`;
    })
    .join("\n");
}

/**
 * The resolve prompt's variables for the merge it resolves. The wave-end
 * steward lists every gate; the flow's task-local resolve step passes
 * `fastGatesOnly` so it lists only the fast gates the kernel judges in-flow.
 */
export function resolveVars(
  runtime: KernelRuntime,
  worktree: string,
  branch: string,
  head: string,
  conflicts: string[],
  records: StepRecord[],
  repos?: readonly Pick<TaskTreeRepo, "repoRoot" | "path">[],
  gateLogPath?: string,
  options: {
    fastGatesOnly?: boolean;
    targets?: readonly ResolveTarget[];
  } = {},
): Record<string, string> {
  const base = recordedBaseGates(records);
  const vars: Record<string, string> = {
    worktree,
    worktrees: repoWorktreesText(
      runtime,
      taskSlugForWorktree(runtime, worktree),
      repos,
    ),
    branch,
    integration_head: head,
    conflicts: conflicts.join(", ") || "none",
    gate_log_path: gateLogPath ?? "none",
  };
  defineLazyPromptVar(vars, "gate_commands", () =>
    gateCommandsText(
      runtime.store.goalDir,
      runtime.configs.repo.gates,
      options.fastGatesOnly ? "fast" : undefined,
    ),
  );
  defineLazyPromptVar(vars, "base_gates", () =>
    formatBaseGates(
      withUnrunGates(
        base,
        records,
        resolveGates(runtime.store.goalDir, runtime.configs.repo.gates),
      ),
    ),
  );
  defineLazyPromptVar(vars, "pending_merges", () => {
    const targets =
      options.targets !== undefined && options.targets.length > 0
        ? options.targets
        : [{ repo: "", repoRoot: "", worktree, branch, head, conflicts }];
    return resolveTargetsText(targets);
  });
  return vars;
}

/**
 * Commits the merge the resolve turn settled in the worktree. A file still
 * carrying conflict markers is not settled: the empty end leaves the worktree
 * for the caller's unresolved path to abort.
 */
export async function settleMergeTurn(
  runtime: KernelRuntime,
  meta: { iteration: number; slug: string; round: number },
  cwd: string,
  message: string,
): Promise<RecordEnd> {
  // A sibling still carrying markers must not be swept into the shared commit.
  // A thrown add or commit ends a failed commit record instead of escaping.
  let committed: string | null;
  let edits: Awaited<ReturnType<typeof commitTaskRepos>>["edits"];
  let lostGoalChanges: Awaited<
    ReturnType<typeof commitTaskRepos>
  >["lostGoalChanges"];
  let goalChangeEvidenceErrors: Awaited<
    ReturnType<typeof commitTaskRepos>
  >["goalChangeEvidenceErrors"];
  let turn: Awaited<ReturnType<typeof runtime.store.startRecord>> | undefined;
  try {
    const exclude = gateScratchDirs(runtime.configs.repo.gates);
    for (const { path: worktree } of await taskRepoWorktrees(
      runtime,
      meta.slug,
      cwd,
    )) {
      await stageAll(worktree, exclude);
      if ((await hasConflictMarkers(worktree)).length > 0) return {};
    }
    turn = await runtime.store.startRecord(
      scriptMeta(meta.iteration, "commit", meta),
    );
    ({
      sha: committed,
      edits,
      lostGoalChanges,
      goalChangeEvidenceErrors,
    } = await commitTaskRepos(runtime, meta.slug, cwd, message, {
      captureMergeLoss: true,
    }));
  } catch (err) {
    const cause = makeCause("failed", errorMessage(err));
    const record =
      turn ??
      (await runtime.store.startRecord(
        scriptMeta(meta.iteration, "commit", meta),
      ));
    // Finish the commit record, but return a bare end: the finished
    // StepRecord's header (seq/step/actor) must never leak into the
    // settling turn's own end file through the settle spread.
    await record.finish({ ok: false, cause });
    return { ok: false, cause };
  }
  const started = Date.parse(turn.meta.startedAt);
  const head = await headSha(cwd);
  const tree = await taskTreeTuple(runtime, meta.slug, cwd);
  const wallMs = Number.isFinite(started)
    ? Math.max(0, Date.now() - started)
    : 0;
  await turn.finish({
    ok: true,
    commit: committed ?? head,
    tree,
    edits,
    ...(lostGoalChanges.length > 0 ? { lostGoalChanges } : {}),
    ...(goalChangeEvidenceErrors.length > 0
      ? { goalChangeEvidenceErrors }
      : {}),
    wallMs,
  });
  return { commit: committed ?? head, tree, edits };
}

function fileHash(file: string): string {
  try {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

/** Snapshots the conflicted worktree before the resolve turn runs. */
async function snapshotConflictMerge(
  cwd: string,
  conflicts: readonly string[],
): Promise<ConflictSnapshot> {
  const baseHead = await headSha(cwd);
  const touched = new Set<string>(conflicts);
  for (const entry of await porcelainStatus(cwd)) {
    touched.add(entry.path);
    if (entry.from) touched.add(entry.from);
  }
  const conflictSet = new Set(conflicts);
  const baseline = new Map<string, string>();
  for (const rel of touched) {
    if (conflictSet.has(rel)) continue;
    baseline.set(rel, fileHash(path.join(cwd, rel)));
  }
  return { baseHead, touched: [...touched].sort(), baseline };
}

/**
 * Tracked paths the resolve turn changed outside its conflict set: a path the
 * merge did not touch at all, or a cleanly merged path whose content no longer
 * matches the snapshot. Both are un-reviewed work and must return to review.
 */
export async function outsideConflictChanges(
  cwd: string,
  snapshot: ConflictSnapshot,
  conflicts: readonly string[],
  commit: string,
): Promise<string[]> {
  const conflictSet = new Set(conflicts);
  const touched = new Set(snapshot.touched);
  const outside = new Set<string>();
  const diff = await git(cwd, [
    "diff",
    "--name-only",
    snapshot.baseHead,
    commit,
  ]);
  for (const rel of diff.stdout
    .split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean)) {
    if (!conflictSet.has(rel) && !touched.has(rel)) outside.add(rel);
  }
  for (const [rel, before] of snapshot.baseline) {
    if (fileHash(path.join(cwd, rel)) !== before) outside.add(rel);
  }
  return [...outside].sort();
}

interface PendingMerge {
  kind: "pending";
  head: string;
  conflicts: string[];
}

async function unmergedOrDiff(cwd: string, ref: string): Promise<string[]> {
  const conflicts = await unmergedFiles(cwd);
  if (conflicts.length > 0) return conflicts;
  const diff = await git(cwd, ["diff", "--name-only", "HEAD", ref], {
    allowFail: true,
  });
  return diff.stdout
    .split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .sort();
}

async function mergeFreshHead(
  runtime: KernelRuntime,
  cwd: string,
  paths: GoalPaths,
): Promise<PendingMerge | ResolvePreparation> {
  const status = await git(cwd, ["status", "--porcelain"], {
    allowFail: true,
  });
  if (status.code !== 0 || status.stdout.trim() !== "") {
    return {
      kind: "error",
      cause:
        "the task worktree has uncommitted changes; a resolve turn needs a clean branch",
    };
  }
  const head = await integrationHead(runtime, paths);
  try {
    const attempt = await mergeRef(
      cwd,
      head,
      repoFor(runtime, paths).identityEnv(),
      { leaveConflict: true },
    );
    if (attempt.ok) return { kind: "clean" };
    return { kind: "pending", head, conflicts: attempt.paths };
  } catch (error) {
    if (error instanceof WorktreeConflictError) {
      return { kind: "error", cause: error.message };
    }
    throw error;
  }
}

/**
 * Puts the task branch into the merge the resolve turn settles: a creation
 * merge already in flight is kept, a crashed turn's MERGE_HEAD resumes its
 * partial work, and a clean tree merges the current integration head with the
 * conflict left in place. A head that merges cleanly needs no turn. `paths`
 * names the repo the worktree belongs to; it defaults to the primary's.
 */
export async function prepareResolve(
  runtime: KernelRuntime,
  cwd: string,
  creation: { head: string; paths: string[] } | undefined,
  paths: GoalPaths = runtime.paths,
): Promise<ResolvePreparation> {
  let pending: PendingMerge;
  if (creation) {
    pending = {
      kind: "pending",
      head: creation.head,
      conflicts:
        creation.paths.length > 0 ? creation.paths : await unmergedFiles(cwd),
    };
  } else {
    const inFlight = await mergeHeadSha(cwd);
    if (inFlight) {
      pending = {
        kind: "pending",
        head: inFlight,
        conflicts: await unmergedOrDiff(cwd, inFlight),
      };
    } else {
      const fresh = await mergeFreshHead(runtime, cwd, paths);
      if (fresh.kind !== "pending") return fresh;
      pending = fresh;
    }
  }
  return {
    kind: "conflict",
    head: pending.head,
    conflicts: pending.conflicts,
    snapshot: await snapshotConflictMerge(cwd, pending.conflicts),
  };
}

/**
 * Why the resolve turn did not settle the merge, or null when it did. A
 * committed merge always has the integration head in its ancestry and no
 * MERGE_HEAD; markers left staged never reach the settle's commit.
 */
export async function unresolvedResolve(
  cwd: string,
  head: string,
  conflicts: readonly string[],
): Promise<string | null> {
  const flagged = await hasConflictMarkers(cwd);
  const inFlight = await mergeHeadSha(cwd);
  let merged = true;
  try {
    merged = await isAncestor(cwd, head, await headSha(cwd));
  } catch {
    merged = false;
  }
  if (flagged.length === 0 && !inFlight && merged) return null;
  const files = flagged.length > 0 ? flagged : [...conflicts];
  const named = files.join(", ") || "git reported no unmerged paths";
  if (flagged.length > 0) return `${named} still carry conflict markers`;
  if (inFlight) return `${named}: the merge is still in progress`;
  return `${named}: the integration head was not merged`;
}
