/** The steward's merge attempt: worktree, turn and settle. */

import path from "node:path";
import { commitAll } from "../../core/git/commit.js";
import { git } from "../../core/git/exec.js";
import { unmergedFiles } from "../../core/git/merge.js";
import { errorMessage } from "../../core/text.js";
import type { SessionRef } from "../../harness/types.js";
import { runAgentTurn } from "../agent.js";
import { formatCause, makeCause } from "../cause.js";
import { gateScratchDirs } from "../gate-command.js";
import { boundaryTarget, compactSession } from "../flow-context.js";
import { abortMerge, resolveVars, settleMergeTurn } from "../merge-conflict.js";
import { classifyTurn, outageStopOf } from "../outage-retry.js";
import { KERNEL_TURN_STEPS } from "../outcome.js";
import { kernelStepOutcomeSchema } from "../outcome-schemas.js";
import { materialHash } from "../task-material.js";
import type {
  Cause,
  KernelRuntime,
  Outcome,
  StepRecord,
  TaskFile,
  TaskState,
} from "../types.js";
import type { EnsuredWorktree } from "../worktree.js";
import {
  containmentSnapshot,
  containmentViolation,
  ensureTaskWorktree,
  headSha,
  integrationHead,
} from "../worktree.js";
import { syncBranch } from "../worktree/sync.js";
import { taskRepoWorktrees } from "../worktree/trees.js";
import type {
  MergeAttempt,
  StewardAttempt,
  StewardCandidate,
} from "./types.js";

export function pointerConcern(
  slug: string,
  status: Cause,
  worktree: string,
  branch: string,
): Outcome {
  return {
    status: "done",
    summary: `steward held ${slug}: unresolvable merge`,
    concerns: [
      {
        kind: "risk",
        calibration: "architect",
        text: `steward: ${slug} unmerged (${formatCause(status)}); worktree ${worktree}; branch ${branch}`,
        evidence: `records steward ${slug}`,
      },
    ],
    forward: [],
  };
}

/** Commits the merge HEAD already built in the steward worktree. */
async function commitMerge(
  runtime: KernelRuntime,
  task: TaskFile,
  cwd: string,
): Promise<{ ok: true } | { ok: false; cause: Cause }> {
  try {
    const commit = await commitAll(
      runtime.repo,
      cwd,
      `factory: ${task.slug} merge integration head`,
      { exclude: gateScratchDirs(runtime.configs.repo.gates) },
    );
    if (commit) return { ok: true };
    return {
      ok: false,
      cause: makeCause("merge-failed", "merge produced no commit"),
    };
  } catch (err) {
    return {
      ok: false,
      cause: makeCause(
        "merge-failed",
        `merge commit failed: ${errorMessage(err)}`,
      ),
    };
  }
}

/** The worktree a steward attempt needs, or the failure that ends it. */
async function stewardWorktree(
  runtime: KernelRuntime,
  task: TaskFile,
): Promise<{ ensured: EnsuredWorktree } | { attempt: StewardAttempt }> {
  const ensured = await ensureTaskWorktree(runtime, task);
  if (ensured.error) {
    return {
      attempt: {
        ok: false,
        cause: makeCause(ensured.errorCauseKind ?? "setup", ensured.error),
        agentTurn: false,
      },
    };
  }
  if (ensured.setup && !ensured.setup.ok) {
    return {
      attempt: {
        ok: false,
        cause: makeCause("setup", ensured.setup.error ?? "unknown"),
        agentTurn: false,
      },
    };
  }
  if (ensured.mergeConflict) {
    const named =
      ensured.mergeConflict.paths.join(", ") ||
      "git reported no unmerged paths";
    await abortMerge(ensured.path);
    return {
      attempt: {
        ok: false,
        cause: makeCause("base-conflict", named),
        agentTurn: false,
      },
    };
  }
  return { ensured };
}

/**
 * A conflict-free merge commits itself; a conflict hands over to the steward.
 * A red-after-merge branch commits the merge, then hands over too: the steward
 * is the agent that repairs the red merged result, and a turn that leaves the
 * merge commit untouched settles no repair, so the attempt holds instead of
 * re-queueing the same red.
 */
async function prepareMerge(
  runtime: KernelRuntime,
  task: TaskFile,
  wtPath: string,
  head: string,
  session: SessionRef | undefined,
  candidate: StewardCandidate,
): Promise<MergeAttempt> {
  const before = await headSha(wtPath);
  const merge = await git(wtPath, ["merge", "--no-ff", "--no-commit", head], {
    allowFail: true,
  });
  if (merge.code === 0) {
    const inFlight = await git(
      wtPath,
      ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
      { allowFail: true },
    );
    if (inFlight.code !== 0) {
      // The branch already contains the head a pre-check sync merged: a
      // conflict candidate is already merged, while a red-after-merge
      // candidate still hands its branch to the repair turn.
      if (candidate.kind === "red-after-merge")
        return { before, conflicts: [] };
      return { before, result: { ok: true, agentTurn: false, session } };
    }
    const committed = await commitMerge(runtime, task, wtPath);
    if (!committed.ok) {
      await abortMerge(wtPath);
      return {
        before,
        result: { ok: false, cause: committed.cause, agentTurn: false },
      };
    }
    // The head merged cleanly. A red-after-merge candidate still hands over:
    // its turn repairs the merged result the commit carries, and the merge
    // commit is the baseline a repair must move.
    if (candidate.kind === "red-after-merge") {
      return { before: await headSha(wtPath), conflicts: [] };
    }
    return { before, result: { ok: true, agentTurn: false, session } };
  }
  const conflicts = await unmergedFiles(wtPath);
  if (conflicts.length === 0) {
    await abortMerge(wtPath);
    return {
      before,
      result: {
        ok: false,
        cause: makeCause(
          "merge-failed",
          merge.stderr.trim().slice(-500) || "merge failed without conflicts",
        ),
        agentTurn: false,
      },
    };
  }
  return { before, conflicts };
}

/**
 * Merges each sibling repo's own goal head into its task worktree, so a
 * multi-repo task tree follows base in every repo, not only the primary. The
 * primary is left to `prepareMerge`. A sibling conflict is aborted and ends the
 * attempt with `base-conflict` naming the repo. Siblings merged before it stay
 * merged, and a retry finds them current.
 */
async function syncSiblingRepos(
  runtime: KernelRuntime,
  slug: string,
  primaryWorktree: string,
): Promise<StewardAttempt | undefined> {
  const trees = await taskRepoWorktrees(runtime, slug, primaryWorktree);
  for (const { paths, path: worktree } of trees.slice(1)) {
    const sync = await syncBranch(runtime, worktree, paths);
    if (sync.kind === "current" || sync.kind === "merged") continue;
    const repo = path.basename(paths.repoRoot);
    await abortMerge(worktree);
    const shown = sync.paths.slice(0, 20);
    const named = shown.length
      ? `${shown.map((file) => `${repo}/${file}`).join(", ")}${
          sync.paths.length > shown.length
            ? `, +${sync.paths.length - shown.length} more`
            : ""
        }`
      : sync.kind === "dropped" && sync.detail
        ? `${repo}: ${sync.detail}`
        : `${repo}: git reported no unmerged paths`;
    return {
      ok: false,
      cause: makeCause("base-conflict", named),
      agentTurn: false,
    };
  }
  return undefined;
}

/** A finished turn that produced no merge commit. */
function failedTurn(
  message: string,
  storedSession: SessionRef | undefined,
  outcome: Outcome | undefined,
): StewardAttempt {
  return {
    ok: false,
    cause: makeCause("merge-failed", message),
    ...(storedSession ? { session: storedSession } : {}),
    ...(outcome ? { outcome } : {}),
    agentTurn: true,
  };
}

/** Turns a finished steward turn into the attempt the launch records. */
async function finishStewardAttempt(
  runtime: KernelRuntime,
  wtPath: string,
  before: string,
  breach: string | undefined,
  result: Awaited<ReturnType<typeof runAgentTurn>>,
): Promise<StewardAttempt> {
  if (breach) {
    await abortMerge(wtPath);
    return {
      ok: false,
      cause: makeCause("containment", breach),
      agentTurn: true,
    };
  }
  const stop = result.record.stop;
  const classified = classifyTurn(result);
  const infraStop =
    outageStopOf(classified) ??
    (stop?.kind === "infra"
      ? {
          cause: stop.cause,
          ...(stop.details ? { details: stop.details } : {}),
        }
      : undefined);
  if (infraStop) {
    await abortMerge(wtPath);
    return {
      ok: false,
      infra: {
        kind: "infra",
        cause: infraStop.cause,
        ...(infraStop.details ? { details: infraStop.details } : {}),
      },
      agentTurn: true,
    };
  }
  if (stop?.kind === "cancelled") {
    await abortMerge(wtPath);
    return { ok: false, cancelled: true, agentTurn: true };
  }
  const storedSession = result.record.session;
  const after = await headSha(wtPath);
  if (after === before) {
    await abortMerge(wtPath);
    return failedTurn(
      result.outcome?.summary ?? "steward made no merge commit",
      storedSession,
      result.outcome,
    );
  }
  const mergeHead = await git(
    wtPath,
    ["rev-parse", "-q", "--verify", "MERGE_HEAD"],
    {
      allowFail: true,
    },
  );
  if (mergeHead.code === 0) {
    await abortMerge(wtPath);
    return failedTurn(
      "merge still in progress after the steward attempt",
      storedSession,
      result.outcome,
    );
  }
  return {
    ok: true,
    ...(storedSession ? { session: storedSession } : {}),
    ...(result.outcome ? { outcome: result.outcome } : {}),
    agentTurn: true,
  };
}

/** The steward turn's settle hook: containment, merge settle, compaction. */
function stewardSettle(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  round: number,
  ensured: { path: string; branch: string },
  contained: Awaited<ReturnType<typeof containmentSnapshot>>,
  onBreach: (breach: string | undefined) => void,
): NonNullable<Parameters<typeof runAgentTurn>[1]["settle"]> {
  return async (_record, outcome, live) => {
    const breach = await containmentViolation(
      runtime,
      ensured.path,
      ensured.branch,
      contained,
    );
    onBreach(breach);
    if (breach) {
      return { ok: false, cause: makeCause("containment", breach) };
    }
    const settled = await settleMergeTurn(
      runtime,
      { iteration, slug: task.slug, round },
      ensured.path,
      `factory: ${task.slug} merge integration head`,
    );
    if (!outcome || !live) return settled;
    const compacted = await compactSession(runtime, live);
    if (!compacted) return settled;
    return {
      ...settled,
      session: compacted.session,
      ...(compacted.usage ? { compactUsage: compacted.usage } : {}),
    };
  };
}

async function runStewardTurn(
  runtime: KernelRuntime,
  task: TaskFile,
  records: StepRecord[],
  iteration: number,
  state: TaskState,
  ensured: EnsuredWorktree,
  head: string,
  conflicts: string[],
  session: SessionRef | undefined,
  candidate: StewardCandidate,
): Promise<{
  result: Awaited<ReturnType<typeof runAgentTurn>>;
  breach: string | undefined;
}> {
  const target = boundaryTarget(runtime, "steward");
  const base = records
    .filter((r) => r.slug === task.slug && r.actor === "agent" && r.base)
    .sort((a, b) => b.seq - a.seq)[0]?.base;
  const vars = resolveVars(
    runtime,
    ensured.path,
    ensured.branch,
    head,
    conflicts,
    records,
    ensured.repos,
    candidate.gateLogPath,
  );
  const contained = await containmentSnapshot(runtime, ensured.path);
  let breach: string | undefined;
  const result = await runAgentTurn(runtime, {
    target,
    cwd: ensured.path,
    meta: {
      iteration,
      slug: task.slug,
      step: "steward",
      round: state.round,
      ...(base ? { base } : {}),
      taskHash: materialHash(task),
    },
    vars,
    expectation: KERNEL_TURN_STEPS.steward,
    outcomeSchema: kernelStepOutcomeSchema("steward"),
    session,
    settle: stewardSettle(
      runtime,
      task,
      iteration,
      state.round,
      ensured,
      contained,
      (found) => {
        breach = found;
      },
    ),
  });
  return { result, breach };
}

/**
 * The primary repo's merge, with the steward turn when it conflicts or is red.
 * Siblings wait for it: a primary conflict is attributed to other epics from
 * each repo's merge base with the goal head, which a sibling merge would move.
 */
async function attemptPrimaryMerge(
  runtime: KernelRuntime,
  task: TaskFile,
  records: StepRecord[],
  iteration: number,
  state: TaskState,
  session: SessionRef | undefined,
  candidate: StewardCandidate,
  ensured: EnsuredWorktree,
): Promise<StewardAttempt> {
  const head = await integrationHead(runtime);
  const merge = await prepareMerge(
    runtime,
    task,
    ensured.path,
    head,
    session,
    candidate,
  );
  if ("result" in merge) return merge.result;
  const { before, conflicts } = merge;

  const { result, breach } = await runStewardTurn(
    runtime,
    task,
    records,
    iteration,
    state,
    ensured,
    head,
    conflicts,
    session,
    candidate,
  );
  return finishStewardAttempt(runtime, ensured.path, before, breach, result);
}

export async function attemptStewardMerge(
  runtime: KernelRuntime,
  task: TaskFile,
  records: StepRecord[],
  iteration: number,
  state: TaskState,
  session: SessionRef | undefined,
  candidate: StewardCandidate,
): Promise<StewardAttempt> {
  const prepared = await stewardWorktree(runtime, task);
  if ("attempt" in prepared) return prepared.attempt;
  const { ensured } = prepared;
  const attempt = await attemptPrimaryMerge(
    runtime,
    task,
    records,
    iteration,
    state,
    session,
    candidate,
    ensured,
  );
  if (!attempt.ok) return attempt;
  const siblingFailure = await syncSiblingRepos(
    runtime,
    task.slug,
    ensured.path,
  );
  return siblingFailure ?? attempt;
}
