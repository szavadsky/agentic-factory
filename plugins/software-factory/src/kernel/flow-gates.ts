/**
 * Task gates for one turn: the gate run, the one flake re-run per red gate per
 * tree, the spike report, and the park cause an actionable red names. Also the
 * clean-head resolve that needs no turn.
 */
import type { CheckResult } from "../core/checks/types.js";
import { commitAll } from "../core/git/commit.js";
import { resolveLeasePriority } from "../core/lease-priority.js";
import { errorMessage } from "../core/text.js";
import { makeCause } from "./cause.js";
import {
  ensureTaskRepoSetup,
  nogitWithoutCommits,
  recordSyncSetupFailure,
} from "./flow-sync.js";
import { gateScratchDirs } from "./gate-command.js";
import {
  judgeTree,
  judgedChecks,
  judgedReused,
  judgedReusedSource,
} from "./gate-tree.js";
import type { TaskActionResult, TaskGateRun } from "./flow-types.js";
import { advisoryChecks, newGateFailures } from "./gates.js";
import { rerunGateSubset } from "./infra-rerun.js";
import { adjudicateInfraChecks } from "./infra-verdict.js";
import { recoverDiskFullChecks } from "./infra-gates.js";
import { fastTierOnly } from "./slow-fast.js";
import {
  appendPark,
  finishChecks,
  finishWithInfraError,
  scriptMeta,
  startChecks,
} from "./record.js";
import { checkSpikeReport } from "./spike-report.js";
import type { Cause, KernelRuntime, StepRecord, TaskFile } from "./types.js";
import {
  headSha,
  taskBranchName,
  taskRepoWorktrees,
  taskTreeTuple,
  taskWorktreesRoot,
} from "./worktree.js";
import { isInfraCheck } from "./gate-predicates.js";

/** The park cause for actionable red checks, or undefined when every red is infra. */
export function redGateCause(
  checks: CheckResult[],
  preexisting: ReadonlySet<string>,
): Cause | undefined {
  const red = newGateFailures(checks, preexisting).filter(
    (check) => !isInfraCheck(check),
  );
  return red.length > 0
    ? makeCause("gates", red.map((check) => check.name).join(", "))
    : undefined;
}

/**
 * One re-run for red gates on the same tree: green on the re-run records a
 * `gate-flake`; red again keeps the fix route. Host-failed gates already had
 * their run alone inside the gate runner.
 */
async function rerunRedGates(
  runtime: KernelRuntime,
  meta: {
    iteration: number;
    slug: string;
    round: number;
    architect?: string;
  },
  gateCwd: string,
  checks: CheckResult[],
  preexisting: ReadonlySet<string>,
  prior: readonly StepRecord[],
  tree: string,
  leasePriority?: number,
): Promise<CheckResult[]> {
  const reran = prior.some(
    (rec) =>
      rec.slug === meta.slug &&
      rec.step === "checks" &&
      rec.endedAt &&
      rec.tree === tree,
  );
  if (reran) return checks;
  const targets = new Set(
    newGateFailures(checks, preexisting)
      .filter((check) => !isInfraCheck(check))
      .map((check) => check.name),
  );
  return rerunGateSubset(runtime, gateCwd, tree, checks, targets, {
    meta,
    leasePriority,
  });
}

/**
 * Task gates with one flake re-run: a red gate re-runs once per tree before any fix turn.
 * Gates run once in the task's combined parent.
 * Gates that fail on the host again when run alone route to the infra turn. An
 * unchanged tree reuses its judged run: the same gates cannot say anything new
 * about the same content.
 */
export async function runTaskGates(
  runtime: KernelRuntime,
  task: TaskFile,
  meta: {
    iteration: number;
    slug: string;
    round: number;
    architect?: string;
  },
  worktree: string,
  preexisting: ReadonlySet<string>,
  prior: readonly StepRecord[],
  leasePriority?: number,
): Promise<TaskGateRun> {
  const priority = resolveLeasePriority(leasePriority);
  const tree = await taskTreeTuple(runtime, task.slug, worktree);
  const gateCwd = taskWorktreesRoot(runtime, task.slug);
  const gate = await startChecks(runtime.store, meta);
  try {
    // A `nogit` task with no commits made no git edits to judge, so repo
    // gates on the unchanged tree would only loop it on unrelated reds;
    // real edits (branch ahead) gate normally below.
    if (await nogitWithoutCommits(runtime, task)) {
      await finishChecks(gate, [], { preexisting, tree });
      return { checks: [] };
    }
    const judged = await judgeTree({
      env: runtime,
      cwd: gateCwd,
      tree,
      ...fastTierOnly(runtime),
      owner: task.slug,
      leasePriority: priority,
      reuse: "green",
      preexisting,
      records: prior,
    });
    let checks = judgedChecks(judged);
    const reused = judgedReused(judged)
      ? judgedReusedSource(judged)
      : undefined;
    // A spike's product is its committed report, gated like a repo gate but
    // never re-run: it reads the commit, which a re-run cannot change. A
    // `nogit` type delivers outside git, so it has no report to gate.
    const addSpikeReport = async (): Promise<void> => {
      if (task.kind !== "spike" || task.nogit) return;
      const worktrees = await taskRepoWorktrees(runtime, task.slug, worktree);
      const targets = await Promise.all(
        worktrees.map(async ({ path }) => ({
          worktree: path,
          commit: await headSha(path),
        })),
      );
      checks.push(await checkSpikeReport(targets, task.slug, runtime.prompts));
    };
    if (!reused) {
      const recovered = await recoverDiskFullChecks(
        runtime,
        gateCwd,
        checks,
        async (targets) =>
          judgedChecks(
            await judgeTree({
              env: runtime,
              cwd: gateCwd,
              tree,
              only: targets,
              owner: task.slug,
              leasePriority: priority,
              reuse: "none",
            }),
          ),
      );
      checks = recovered.checks;
      if (recovered.ownerOnly) {
        await finishChecks(gate, checks, { preexisting, tree });
        return {
          checks,
          infra: {
            cause: "crash",
            details: recovered.ownerOnly.message,
            retry: false,
          },
        };
      }
    }
    if (reused) {
      await addSpikeReport();
      if (task.advisory) checks = advisoryChecks(checks);
      await finishChecks(gate, checks, {
        preexisting,
        tree,
        reusedFrom: reused,
      });
      return { checks };
    }

    checks = await rerunRedGates(
      runtime,
      meta,
      gateCwd,
      checks,
      preexisting,
      prior,
      tree,
      priority,
    );
    await addSpikeReport();
    if (task.advisory) checks = advisoryChecks(checks);
    const adjudicated = await adjudicateInfraChecks(
      runtime,
      meta.iteration,
      "checks",
      gateCwd,
      checks,
      preexisting,
      {
        slug: meta.slug,
        round: meta.round,
        lock: true,
        leasePriority: priority,
      },
    );
    checks = adjudicated.checks;
    await finishChecks(gate, checks, { preexisting, tree });
    return {
      checks,
      // Adjudication already ran the infra verdict and its prescribed retry.
      ...(adjudicated.infra
        ? { infra: { ...adjudicated.infra, retry: false } }
        : {}),
      ...(adjudicated.cancelled ? { cancelled: true } : {}),
    };
  } catch (err) {
    await finishWithInfraError(gate, err);
    throw err;
  }
}

/**
 * A resolve step whose head merged cleanly needs no turn: commit the merge,
 * gate its tree, and park when a gate is red. The record still settles the
 * conflict, so derive consumes the merge and retries it.
 */
export async function finishCleanResolve(
  runtime: KernelRuntime,
  task: TaskFile,
  meta: {
    iteration: number;
    slug: string;
    round: number;
    revision: number;
    architect?: string;
  },
  worktree: string,
  preexisting: ReadonlySet<string>,
  prior: readonly StepRecord[],
  leasePriority?: number,
): Promise<TaskActionResult> {
  const before = await headSha(worktree);
  const branch = taskBranchName(runtime, task.slug);
  let committed: string | null;
  try {
    committed = await commitAll(
      runtime.repo,
      worktree,
      `factory: ${task.slug} merge integration head`,
      { exclude: gateScratchDirs(runtime.configs.repo.gates) },
    );
  } catch (err) {
    const cause = makeCause("failed", errorMessage(err));
    await runtime.store.appendRecord(
      scriptMeta(meta.iteration, "resolve", meta),
      { ok: false, cause },
    );
    await appendPark(runtime.store, meta, cause, {
      step: "resolve",
      branch,
      commit: before,
    });
    return {};
  }
  const commit = committed ?? before;
  const tree = await taskTreeTuple(runtime, task.slug, worktree);
  await runtime.store.appendRecord(
    scriptMeta(meta.iteration, "resolve", meta),
    {
      ok: true,
      commit,
      tree,
      cause: makeCause(
        "note",
        committed
          ? "auto-merged the integration head without a turn"
          : "the integration head was already merged",
      ),
    },
  );
  // A clean resolve merges every repo's integration head after
  // `openTaskWorktree`, so re-check setup in every task repo worktree before
  // gating in case any merge updated a lockfile.
  const setupError = await ensureTaskRepoSetup(runtime, task.slug, worktree);
  if (setupError !== undefined) {
    return recordSyncSetupFailure(runtime, meta, setupError);
  }
  const gated = await runTaskGates(
    runtime,
    task,
    meta,
    worktree,
    preexisting,
    prior,
    leasePriority,
  );
  if (gated.infra) return { infra: gated.infra };
  if (gated.cancelled) return { cancelled: true };
  const red = redGateCause(gated.checks, preexisting);
  if (red)
    await appendPark(runtime.store, meta, red, {
      step: "resolve",
      branch,
      commit,
    });
  return {};
}
