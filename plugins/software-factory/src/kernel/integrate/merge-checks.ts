/** The merge's gate checks, kept-gate reruns and landing a merged task. */

import * as path from "node:path";
import { ensureWorktreeSetup } from "../../core/checks/setup.js";
import type { CheckResult } from "../../core/checks/types.js";
import { errorMessage } from "../../core/text.js";
import { preexistingRed, recordedBaseGates } from "../baseline.js";
import { makeCause } from "../cause.js";
import { CLEANLINESS_CHECK } from "../cleanliness.js";
import {
  preexistingWithLedger,
  recordGoalGateRun,
} from "../gate-identity-ledger.js";
import { judgedTree } from "../gate-tree.js";
import {
  advisoryChecks,
  isInfraCheck,
  newGateFailures,
  newRedChecks,
  reapGateProcesses,
  runGates,
  stampAttribution,
} from "../gates.js";
import { isTimeoutGate, markInfraGates } from "../infra-gates.js";
import { fastTierOnly } from "../slow-fast.js";
import { adjudicateInfraChecks, rerunGateSubset } from "../infra-verdict.js";
import { integrationExclusive } from "../integration-lock.js";
import { taskMeta } from "../flow-meta.js";
import {
  appendFinish,
  finishChecks,
  finishWithInfraError,
  scriptMeta,
  startChecks,
} from "../record.js";
import { taskArchitect } from "../tasks.js";
import type {
  Cause,
  KernelRuntime,
  StepRecord,
  TaskFile,
  TaskState,
} from "../types.js";
import {
  headTreeTuple,
  integrationHead,
  mergeTreeTuple,
  removeMergeScratches,
  resetMergeScratch,
} from "../worktree.js";
import {
  failMerge,
  IntegrationMovedError,
  judgedChecks,
  refMoveAndSync,
} from "./merge.js";
import {
  recoverOpenMerge,
  rollbackRefMoves,
  squashTaskBranches,
  taskBranchAhead,
} from "./landing.js";
import type { GoalHeadJudgement, MergePlan, MergeResult } from "./types.js";

/** The recorded green run for this tree, when the merge may reuse it. */
function judgedMergeChecks(
  records: StepRecord[],
  slug: string,
  mergedTree: string,
  preexisting: ReadonlySet<string>,
):
  | {
      checks: CheckResult[];
      skipCause?: Cause;
      testRuntimesFrom?: number;
    }
  | undefined {
  const judged = judgedChecks(records, slug, mergedTree, preexisting);
  if (!judged) return undefined;
  return {
    // Cleanliness reads the base and head, not the tree the merge reused.
    checks: (judged.checks ?? []).filter(
      (check) => check.name !== CLEANLINESS_CHECK,
    ),
    testRuntimesFrom: judged.seq,
    skipCause: makeCause(
      "note",
      `skipped merge-checks: merged tree equals checked tree ${mergedTree}`,
    ),
  };
}

/** The red merge's cause: the new gates it names. */
function mergeRedCause(red: CheckResult[]): Cause {
  const actionable = red.filter((check) => !isInfraCheck(check));
  return makeCause("gates", actionable.map((check) => check.name).join(", "));
}

type MergeChecksOutcome =
  | {
      kind: "ok";
      checks: CheckResult[];
      skipCause?: Cause;
      testRuntimesFrom?: number;
    }
  | { kind: "failed" }
  | { kind: "infra"; infra?: MergeResult["infra"]; cancelled?: boolean };

async function settleMergeChecks(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  round: number,
  gateCwd: string,
  mergedTree: string,
  preexisting: ReadonlySet<string>,
): Promise<MergeChecksOutcome> {
  const meta = {
    iteration,
    slug: task.slug,
    round,
    architect: taskArchitect(task),
  };
  const gate = await startChecks(runtime.store, meta, { step: "merge-checks" });
  let ran: CheckResult[];
  let adjudicated: Awaited<ReturnType<typeof adjudicateInfraChecks>>;
  let record: StepRecord;
  try {
    ran = await runGates(runtime, gateCwd, {
      ...fastTierOnly(runtime),
      owner: task.slug,
    });
    markInfraGates(ran);
    if (task.advisory) ran = advisoryChecks(ran);
    ran = await rerunMergeGates(
      runtime,
      meta,
      gateCwd,
      mergedTree,
      ran,
      preexisting,
    );
    adjudicated = await adjudicateInfraChecks(
      runtime,
      iteration,
      "merge-checks",
      gateCwd,
      ran,
      preexisting,
      { slug: task.slug, round, lock: false },
    );
    ran = adjudicated.checks;
    record = await finishChecks(gate, ran, {
      preexisting,
      tree: mergedTree,
    });
  } catch (err) {
    await finishWithInfraError(gate, err);
    throw err;
  }
  if (adjudicated.infra || adjudicated.cancelled) {
    await removeMergeScratches(runtime);
    return {
      kind: "infra",
      ...(adjudicated.infra
        ? { infra: { kind: "infra", ...adjudicated.infra } }
        : {}),
      ...(adjudicated.cancelled ? { cancelled: true } : {}),
    };
  }
  const red = newGateFailures(ran, preexisting);
  if (red.length > 0) {
    // The merge record closes outside `finishChecks`, so stamp its checks
    // here: its merge-gate names read the same attribution as the run.
    await failMerge(
      runtime,
      task,
      iteration,
      round,
      mergeRedCause(red),
      stampAttribution(ran, preexisting),
      record.seq,
    );
    return { kind: "failed" };
  }
  return { kind: "ok", checks: ran, testRuntimesFrom: record.seq };
}

/** Runs (or reuses) merge gates; handles setup, timeout/flake reruns and infra adjudication. */
async function mergeChecks(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  round: number,
  landing: MergePlan,
  records: StepRecord[],
  preexisting: ReadonlySet<string>,
): Promise<MergeChecksOutcome> {
  const scratchByRepo = new Map(landing.scratches);
  const mergedTree = await mergeTreeTuple(runtime, scratchByRepo);
  const judged = judgedMergeChecks(records, task.slug, mergedTree, preexisting);
  if (judged) return { kind: "ok", ...judged };
  for (const scratch of landing.scratches.values()) {
    const setup = await ensureWorktreeSetup({
      commands: runtime.configs.repo.setup,
      cwd: scratch,
    });
    if (setup && !setup.ok) {
      await failMerge(
        runtime,
        task,
        iteration,
        round,
        makeCause("setup", setup.error ?? "unknown"),
      );
      return { kind: "failed" };
    }
  }
  return settleMergeChecks(
    runtime,
    task,
    iteration,
    round,
    landing.gateCwd,
    mergedTree,
    preexisting,
  );
}

/**
 * Serial squash-merge queue. The squash commit is built and gated in a scratch
 * worktree detached at the current integration head; the integration ref moves
 * only after green, and the stable goal checkout is synced afterwards.
 */
/** Moves integration refs to the gated squash commits and records the merge. */
async function landMergedTask(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  round: number,
  landing: MergePlan,
  checked: Extract<MergeChecksOutcome, { kind: "ok" }>,
): Promise<void> {
  const { checks, skipCause, testRuntimesFrom } = checked;
  const turn = await runtime.store.startRecord({
    ...scriptMeta(iteration, "merge", {
      slug: task.slug,
      round,
      architect: taskArchitect(task),
    }),
    commit: landing.commit,
    refMoves: landing.refMoves,
  });
  try {
    for (const move of landing.refMoves) {
      const squash = landing.squashes.find(
        (candidate) => candidate.paths.repoRoot === move.repoRoot,
      );
      if (!squash) {
        throw new Error(`no squash found for ref move at ${move.repoRoot}`);
      }
      await refMoveAndSync(runtime, move.to, move.from, squash.paths);
    }
  } catch (err) {
    try {
      const rollback = await rollbackRefMoves(runtime, landing.refMoves);
      await removeMergeScratches(runtime);
      const failedRepos = rollback.conflicts.map((move) =>
        path.basename(move.repoRoot),
      );
      const note = `; rolled back ${rollback.rolledBack.length} ref moves${
        failedRepos.length > 0
          ? `; could not roll back: ${failedRepos.join(", ")}`
          : ""
      }`;
      await turn.finish({
        ok: false,
        cause:
          err instanceof IntegrationMovedError
            ? makeCause("integration-moved", `${err.detail}${note}`)
            : makeCause("merge-failed", `${errorMessage(err)}${note}`),
        refMoves: [],
      });
    } catch (rollbackErr) {
      await finishWithInfraError(turn, rollbackErr);
      throw rollbackErr;
    }
    return;
  }
  await turn.finish({
    ok: true,
    commit: landing.commit,
    refMoves: landing.refMoves,
    checks,
    ...(skipCause ? { cause: skipCause } : {}),
    ...(testRuntimesFrom !== undefined ? { testRuntimesFrom } : {}),
  });
}

export async function mergeTask(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  state: TaskState,
): Promise<MergeResult> {
  return integrationExclusive(runtime, async () => {
    const round = state.round;
    const records = await runtime.store.listRecords();
    if (
      records.some(
        (r) => r.slug === task.slug && r.step === "merge" && r.ok === true,
      )
    ) {
      return {};
    }
    if (await recoverOpenMerge(runtime, task, records, iteration, round)) {
      return {};
    }

    // A nogit development task that committed nothing ends with its report
    // and no merge; one that committed lands like any development task.
    if (task.nogit && !(await taskBranchAhead(runtime, task))) {
      await appendFinish(
        runtime.store,
        runtime.paths.repoRoot,
        taskMeta(task, state, iteration),
        task,
      );
      return {};
    }
    const landing = await squashTaskBranches(
      runtime,
      task,
      iteration,
      round,
      records,
    );
    if (!landing) return {};
    const base = recordedBaseGates(records);
    const preexisting = await preexistingWithLedger(
      runtime.store,
      records,
      preexistingRed(base),
      { base, task, flows: runtime.configs.process.flows },
    );
    const checked = await mergeChecks(
      runtime,
      task,
      iteration,
      round,
      landing,
      records,
      preexisting,
    );
    if (checked.kind === "failed") return {};
    if (checked.kind === "infra") {
      return checked.cancelled ? { cancelled: true } : { infra: checked.infra };
    }
    await landMergedTask(runtime, task, iteration, round, landing, checked);
    return {};
  });
}

/**
 * Re-runs timed-out and actionable red merge gates once on the same tree: a
 * flip to green records a `gate-flake`, a repeat red lands on normal
 * adjudication, and a repeat timeout routes to the infra turn.
 */
async function rerunMergeGates(
  runtime: KernelRuntime,
  meta: {
    iteration: number;
    slug: string;
    round: number;
    architect?: string;
  },
  gateCwd: string,
  tree: string,
  checks: CheckResult[],
  preexisting: ReadonlySet<string>,
): Promise<CheckResult[]> {
  const failing = newGateFailures(checks, preexisting);
  const timedOut = failing.filter(isTimeoutGate);
  const red = failing.filter((check) => !isInfraCheck(check));
  const targets = new Set([
    ...red.map((check) => check.name),
    ...timedOut.map((check) => check.name),
  ]);
  return rerunGateSubset(runtime, gateCwd, tree, checks, targets, {
    meta,
    replaceInfraFor: new Set(timedOut.map((check) => check.name)),
  });
}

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
      let checks = await runGates(runtime, scratch, fastTierOnly(runtime));
      markInfraGates(checks);
      const timedOut = newGateFailures(checks, preexisting).filter(
        isTimeoutGate,
      );
      if (timedOut.length > 0) {
        const targets = new Set(timedOut.map((check) => check.name));
        checks = await rerunGateSubset(
          runtime,
          scratch,
          tree,
          checks,
          targets,
          {
            replaceInfraFor: targets,
          },
        );
      }
      const judgedChecks = await adjudicateInfraChecks(
        runtime,
        iteration,
        "goal-head",
        scratch,
        checks,
        preexisting,
        { lock: false },
      );
      checks = judgedChecks.checks;
      const record = await finishChecks(turn, checks, { preexisting, tree });
      if (!judgedChecks.infra && !judgedChecks.cancelled) {
        await recordGoalGateRun(runtime.store, checks, {
          source: "goal-head",
          seq: record.seq,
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
    { base, flows: runtime.configs.process.flows },
  );
  const judged = judgedTree(records, tree, preexisting);
  if (judged)
    return {
      record: judged.record,
      red: newRedChecks(judged.checks, preexisting),
    };

  return integrationExclusive(runtime, () =>
    runGoalHeadScratchChecks(runtime, iteration, head, tree, preexisting),
  );
}
