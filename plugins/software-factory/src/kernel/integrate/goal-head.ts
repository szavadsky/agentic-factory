/** The integration head's gate verdict. */

import { ensureWorktreeSetup } from "../../core/checks/setup.js";
import { resetBaselineWorktree } from "../baseline-reuse.js";
import { preexistingRed, recordedBaseGates } from "../baseline.js";
import { makeCause } from "../cause.js";
import { devCicdGateCatalog } from "../dev-cicd-gates.js";
import {
  preexistingWithLedger,
  recordGoalGateRun,
} from "../gate-identity-ledger.js";
import {
  judgeTree,
  judgedChecks,
  judgedGates,
  judgedReusedSource,
} from "../gate-tree.js";
import { newRedChecks, reapGateProcesses } from "../gates.js";
import { recoverDiskFullChecks } from "../infra-gates.js";
import { fastTierGates, fastTierOnly } from "../slow-fast.js";
import { adjudicateInfraChecks } from "../infra-verdict.js";
import { MERGE_LEASE_PRIORITY } from "../next.js";
import { finishChecks, finishWithInfraError, scriptMeta } from "../record.js";
import type { KernelRuntime, StepRecord } from "../types.js";
import {
  captureIntegrationHeads,
  goalHeadScratchPath,
  goalHeadScratchRoot,
  headTreeTuple,
  repoFor,
} from "../worktree.js";
import type { GoalHeadJudgement } from "./types.js";

/** Record step of the gate run on the integration head itself. */
const GOAL_HEAD_STEP = "goal-head";

/** The captured heads and tree tuple one goal-head verdict judges. */
interface GoalHeadTarget {
  head: string;
  heads: readonly string[];
  byRepo: ReadonlyMap<string, string>;
  tree: string;
}

function goalRepoPaths(runtime: KernelRuntime) {
  return runtime.repoPaths.length > 0 ? runtime.repoPaths : [runtime.paths];
}

function withJudgedHead(record: StepRecord, head: string): StepRecord {
  return record.commit === head ? record : { ...record, commit: head };
}

/** Snapshot every repo's integration head and the tree tuple they name. */
async function goalHeadTarget(runtime: KernelRuntime): Promise<GoalHeadTarget> {
  const captured = await captureIntegrationHeads(runtime);
  return {
    head: captured.head,
    heads: captured.heads,
    byRepo: captured.byRepo,
    tree: await headTreeTuple(runtime, captured.head, captured.byRepo),
  };
}

/**
 * Resets the dedicated goal-head scratch worktrees to the captured heads, one
 * detached tree per repo. Never the merge scratch: a landing can run in it
 * while the head is judged.
 */
async function resetGoalHeadScratch(
  runtime: KernelRuntime,
  target: GoalHeadTarget,
): Promise<string> {
  const root = goalHeadScratchRoot(runtime);
  for (const paths of goalRepoPaths(runtime)) {
    const head = target.byRepo.get(paths.repoRoot);
    if (head === undefined) {
      throw new Error(`no captured goal head for ${paths.repoRoot}`);
    }
    const dir = goalHeadScratchPath(runtime, paths, root);
    await repoFor(runtime, paths).writeLock.runExclusive(async () => {
      const ready = await resetBaselineWorktree(paths.repoRoot, dir, head);
      if (!ready.ok) {
        throw new Error(
          `could not create goal-head worktree at ${dir}: ${ready.error}`,
        );
      }
    });
  }
  return root;
}

/**
 * The integration head's gate verdict — the one place head redness is
 * established. A task's merge-check judges a merged result that never landed,
 * so it cannot speak for the head; gating the head can. The head's tree is the
 * key: a tree an earlier run already judged (the merge that just landed gated
 * the tree the head now has) reuses that run, so a wave end pays for the gates
 * once per head tree. The gates run in the goal-head's own detached scratch at
 * the captured heads, never in the goal checkout (which the boundary also
 * uses), the merge scratch (which landings use) or under the publication lock.
 */
async function runGoalHeadScratchChecks(
  runtime: KernelRuntime,
  iteration: number,
  target: GoalHeadTarget,
  preexisting: ReadonlySet<string>,
  records: readonly StepRecord[],
): Promise<GoalHeadJudgement | undefined> {
  const scratch = await resetGoalHeadScratch(runtime, target);
  try {
    for (const paths of goalRepoPaths(runtime)) {
      const dir = goalHeadScratchPath(runtime, paths, scratch);
      const setup = await ensureWorktreeSetup({
        commands: runtime.configs.repo.setup,
        cwd: dir,
      });
      if (setup && !setup.ok) {
        await runtime.store.appendRecord(
          { ...scriptMeta(iteration, GOAL_HEAD_STEP), commit: target.head },
          {
            ok: false,
            cause: makeCause("setup", setup.error ?? "unknown"),
            tree: target.tree,
          },
        );
        return undefined;
      }
    }
    const turn = await runtime.store.startRecord({
      ...scriptMeta(iteration, GOAL_HEAD_STEP),
      commit: target.head,
    });
    try {
      let checks = judgedChecks(
        await judgeTree({
          env: runtime,
          cwd: scratch,
          tree: target.tree,
          ...fastTierOnly(runtime),
          reuse: "any",
          records,
          leasePriority: MERGE_LEASE_PRIORITY,
        }),
      );
      const recovered = await recoverDiskFullChecks(
        runtime,
        scratch,
        checks,
        async (targets) =>
          judgedChecks(
            await judgeTree({
              env: runtime,
              cwd: scratch,
              tree: target.tree,
              only: targets,
              reuse: "none",
              leasePriority: MERGE_LEASE_PRIORITY,
            }),
          ),
      );
      checks = recovered.checks;
      if (recovered.ownerOnly) {
        const record = await finishChecks(turn, checks, {
          preexisting,
          tree: target.tree,
        });
        return {
          head: target.head,
          heads: target.heads,
          record,
          red: [],
        };
      }
      const adjudicated = await adjudicateInfraChecks(
        runtime,
        iteration,
        "goal-head",
        scratch,
        checks,
        preexisting,
        { lock: false, leasePriority: MERGE_LEASE_PRIORITY },
      );
      checks = adjudicated.checks;
      const record = await finishChecks(turn, checks, {
        preexisting,
        tree: target.tree,
      });
      if (!adjudicated.infra && !adjudicated.cancelled) {
        await recordGoalGateRun(runtime.store, checks, {
          source: "goal-head",
          seq: record.seq,
          gateCatalog: devCicdGateCatalog(runtime),
        });
      }
      return {
        head: target.head,
        heads: target.heads,
        record,
        red: newRedChecks(checks, preexisting),
      };
    } catch (err) {
      await finishWithInfraError(turn, err);
      throw err;
    }
  } finally {
    // Kept for reuse; its tracked state is reset per run.
    await reapGateProcesses(scratch);
  }
}

export async function judgeGoalHead(
  runtime: KernelRuntime,
  iteration: number,
  records: readonly StepRecord[],
): Promise<GoalHeadJudgement | undefined> {
  const target = await goalHeadTarget(runtime);
  const base = recordedBaseGates(records);
  const preexisting = await preexistingWithLedger(
    runtime.store,
    records,
    preexistingRed(base),
    {
      base,
      flows: runtime.configs.process.flows,
      gateCatalog: devCicdGateCatalog(runtime),
    },
  );
  const gates = fastTierGates(runtime);
  if (gates.length > 0) {
    const judged = judgedGates(gates, records, target.tree, { reuse: "any" });
    if (judged.length === gates.length) {
      return {
        head: target.head,
        heads: target.heads,
        record: withJudgedHead(judgedReusedSource(judged)!, target.head),
        red: newRedChecks(judgedChecks(judged), preexisting),
      };
    }
  }

  return runGoalHeadScratchChecks(
    runtime,
    iteration,
    target,
    preexisting,
    records,
  );
}
