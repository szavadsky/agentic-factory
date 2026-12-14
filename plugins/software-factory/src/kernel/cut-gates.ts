/**
 * Cut-time gate baseline: with `gateBaseline` on, the fast gates run once on
 * the tree a task is cut from, keyed by that tree (the combined per-repo tree
 * tuple in a multi-repo project). Failures red at cut are already-failing for
 * that task: bypassed in its verdict, recorded once in the gate ledger linked
 * upstream. Two tasks cut from one goal head share the one judged run.
 */

import type { CheckResult } from "../core/checks/types.js";
import { preexistingRed } from "./baseline-state.js";
import {
  ledgerCheckIdentities,
  ledgerPreexistingKey,
} from "./gate-identity-ledger-identities.js";
import { CUT_GATES_STEP, judgedTree } from "./gate-tree.js";
import { recordGoalGateRun } from "./gate-identity-ledger.js";
import {
  isAdvisoryCheck,
  isIncompleteGateEvidence,
  isInfraCheck,
  isStaleGateCheck,
  runGates,
} from "./gates.js";
import { markInfraGates } from "./infra-gates.js";
import { finishChecks, finishWithInfraError, startChecks } from "./record.js";
import { fastTierOnly } from "./slow-fast.js";
import type { KernelRuntime, StepRecord, TaskFile } from "./types.js";
import {
  ensuredHeadTreeTuple,
  taskTreeTuple,
  taskWorktreesRoot,
  type EnsuredWorktree,
} from "./worktree.js";

const NO_PREEXISTING: ReadonlySet<string> = new Set();

/**
 * The identities a task's cut run already failed on, per test identity when
 * the report named them and per script (gate name) only when it did not —
 * plus the ledger keys the verdict's second stage matches on. Empty when the
 * task has no cut record (option off, or cut before it was enabled).
 */
export function cutPreexisting(
  records: readonly StepRecord[],
  slug: string,
): Set<string> {
  const record = [...records]
    .filter(
      (r) =>
        r.step === CUT_GATES_STEP &&
        r.slug === slug &&
        r.actor === "script" &&
        r.endedAt &&
        r.checks,
    )
    .sort((a, b) => b.seq - a.seq)[0];
  if (!record) return new Set();
  const inherited = preexistingRed({
    commit: record.base ?? "",
    ok: record.ok !== false,
    checks: record.checks!,
  });
  for (const check of record.checks!) {
    if (
      check.ok ||
      isInfraCheck(check) ||
      isAdvisoryCheck(check) ||
      isStaleGateCheck(check) ||
      isIncompleteGateEvidence(check)
    )
      continue;
    for (const identity of ledgerCheckIdentities(check)) {
      inherited.add(ledgerPreexistingKey(identity.gate, identity.fingerprint));
    }
  }
  return inherited;
}

/** `baseSet` widened with the task's cut-run identities. */
export function withCutPreexisting(
  records: readonly StepRecord[],
  slug: string,
  baseSet: ReadonlySet<string>,
): Set<string> {
  const cut = cutPreexisting(records, slug);
  return cut.size === 0 ? new Set(baseSet) : new Set([...baseSet, ...cut]);
}

async function recordReusedCut(
  runtime: KernelRuntime,
  slug: string,
  meta: { iteration: number; round: number },
  tree: string,
  judged: { record: StepRecord; checks: CheckResult[] },
): Promise<void> {
  const turn = await startChecks(
    runtime.store,
    { iteration: meta.iteration, slug, round: meta.round },
    { step: CUT_GATES_STEP },
  );
  await finishChecks(turn, judged.checks, {
    preexisting: NO_PREEXISTING,
    tree,
    reusedFrom: judged.record,
  });
}

/**
 * Ensures the task's cut run exists and is recorded under its slug. A tree
 * another run already judged is reused (`reusedFrom`), never re-run; a fresh
 * run happens only while the worktree still is the cut tree, so edited trees
 * are never judged at cut after the fact. No-op when the option is off.
 */
export async function ensureCutBaseline(
  runtime: KernelRuntime,
  task: TaskFile,
  ensured: EnsuredWorktree,
  meta: { iteration: number; round: number },
): Promise<void> {
  if (runtime.configs.repo.gateBaseline !== true || task.nogit) return;
  const records = await runtime.store.listRecords();
  const already = records.some(
    (r) =>
      r.step === CUT_GATES_STEP &&
      r.slug === task.slug &&
      r.actor === "script" &&
      r.endedAt,
  );
  if (already) return;
  const tree = await ensuredHeadTreeTuple(runtime, ensured);
  const judged = judgedTree(records, tree, NO_PREEXISTING);
  if (judged) {
    await recordReusedCut(runtime, task.slug, meta, tree, judged);
    return;
  }
  // Pristine cut only: the worktree must still carry the cut tree.
  if ((await taskTreeTuple(runtime, task.slug, ensured.path)) !== tree) return;
  if (fastTierOnly(runtime).only.size === 0) return;
  const turn = await startChecks(
    runtime.store,
    { iteration: meta.iteration, slug: task.slug, round: meta.round },
    { step: CUT_GATES_STEP },
  );
  try {
    const checks = await runGates(
      runtime,
      taskWorktreesRoot(runtime, task.slug),
      {
        ...fastTierOnly(runtime),
        owner: task.slug,
      },
    );
    markInfraGates(checks);
    const record = await finishChecks(turn, checks, {
      preexisting: NO_PREEXISTING,
      tree,
    });
    // Record the reds once, linked upstream: an already-open entry keeps its
    // owner and only gains a sighting, so a known failure is counted, not
    // filed again while its repair is pending.
    await recordGoalGateRun(runtime.store, checks, {
      source: "baseline",
      ownerId: ensured.startPoint,
      seq: record.seq,
    });
  } catch (err) {
    await finishWithInfraError(turn, err);
    throw err;
  }
}
