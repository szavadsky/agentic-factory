/** The integration head's gate verdict. */

import { ensureWorktreeSetup } from "../../core/checks/setup.js";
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
import { integrationExclusive } from "../integration-lock.js";
import { MERGE_LEASE_PRIORITY } from "../next.js";
import { finishChecks, finishWithInfraError, scriptMeta } from "../record.js";
import type { KernelRuntime, StepRecord } from "../types.js";
import {
  headTreeTuple,
  integrationHead,
  resetMergeScratch,
} from "../worktree.js";
import type { GoalHeadJudgement } from "./types.js";

/** Record step of the gate run on the integration head itself. */
const GOAL_HEAD_STEP = "goal-head";

/**
 * The integration head's gate verdict — the one place head redness is
 * established. A task's merge-check judges a merged result that never landed,
 * so it cannot speak for the head; gating the head can. The head's tree is the
 * key: a tree an earlier run already judged (the merge that just landed gated
 * the tree the head now has) reuses that run, so a wave end pays for the gates
 * once per head tree. The gates run in a detached scratch at the head, never
 * in the goal checkout, which the boundary also uses.
 */
async function runGoalHeadScratchChecks(
  runtime: KernelRuntime,
  iteration: number,
  head: string,
  tree: string,
  preexisting: ReadonlySet<string>,
  records: readonly StepRecord[],
): Promise<GoalHeadJudgement | undefined> {
  const scratch = await resetMergeScratch(runtime, head);
  try {
    const setup = await ensureWorktreeSetup({
      commands: runtime.configs.repo.setup,
      cwd: scratch,
    });
    if (setup && !setup.ok) {
      await runtime.store.appendRecord(scriptMeta(iteration, GOAL_HEAD_STEP), {
        ok: false,
        cause: makeCause("setup", setup.error ?? "unknown"),
        tree,
      });
      return undefined;
    }
    const turn = await runtime.store.startRecord(
      scriptMeta(iteration, GOAL_HEAD_STEP),
    );
    try {
      let checks = judgedChecks(
        await judgeTree({
          env: runtime,
          cwd: scratch,
          tree,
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
              tree,
              only: targets,
              reuse: "none",
              leasePriority: MERGE_LEASE_PRIORITY,
            }),
          ),
      );
      checks = recovered.checks;
      if (recovered.ownerOnly) {
        const record = await finishChecks(turn, checks, { preexisting, tree });
        return { record, red: [] };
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
      const record = await finishChecks(turn, checks, { preexisting, tree });
      if (!adjudicated.infra && !adjudicated.cancelled) {
        await recordGoalGateRun(runtime.store, checks, {
          source: "goal-head",
          seq: record.seq,
          gateCatalog: devCicdGateCatalog(runtime),
        });
      }
      return { record, red: newRedChecks(checks, preexisting) };
    } catch (err) {
      await finishWithInfraError(turn, err);
      throw err;
    }
  } finally {
    // Kept for the next merge's setup; its tracked state is reset per run.
    await reapGateProcesses(scratch);
  }
}

export async function judgeGoalHead(
  runtime: KernelRuntime,
  iteration: number,
  records: readonly StepRecord[],
): Promise<GoalHeadJudgement | undefined> {
  const head = await integrationHead(runtime);
  const tree = await headTreeTuple(runtime, head);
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
    const judged = judgedGates(gates, records, tree, { reuse: "any" });
    if (judged.length === gates.length)
      return {
        record: judgedReusedSource(judged)!,
        red: newRedChecks(judgedChecks(judged), preexisting),
      };
  }

  return integrationExclusive(runtime, () =>
    runGoalHeadScratchChecks(
      runtime,
      iteration,
      head,
      tree,
      preexisting,
      records,
    ),
  );
}
