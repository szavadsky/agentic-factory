/** The merge's gate checks and kept-gate reruns. */

import { ensureWorktreeSetup } from "../../core/checks/setup.js";
import type { CheckResult } from "../../core/checks/types.js";
import { makeCause } from "../cause.js";
import { CLEANLINESS_CHECK } from "../cleanliness.js";
import {
  advisoryChecks,
  isInfraCheck,
  newGateFailures,
  runGates,
  stampAttribution,
} from "../gates.js";
import { isTimeoutGate, markInfraGates } from "../infra-gates.js";
import { fastTierOnly } from "../slow-fast.js";
import { adjudicateInfraChecks, rerunGateSubset } from "../infra-verdict.js";
import { taskArchitect } from "../tasks.js";
import { finishChecks, finishWithInfraError, startChecks } from "../record.js";
import type { Cause, KernelRuntime, StepRecord, TaskFile } from "../types.js";
import { mergeTreeTuple, removeMergeScratches } from "../worktree.js";
import { failMerge, judgedChecks } from "./merge.js";
import type { MergeChecksOutcome, MergePlan, MergeResult } from "./types.js";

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

/** New failing merge gates against the inherited set; incomplete evidence always charges. */
export function mergeGateFailures(
  checks: readonly CheckResult[],
  preexisting: ReadonlySet<string>,
): CheckResult[] {
  return newGateFailures(checks, preexisting);
}

async function settleMergeChecks(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  round: number,
  gateCwd: string,
  mergedTree: string,
  preexisting: ReadonlySet<string>,
  scratchSlot: number,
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
    await removeMergeScratches(runtime, scratchSlot);
    return {
      kind: "infra",
      ...(adjudicated.infra
        ? { infra: { kind: "infra", ...adjudicated.infra } }
        : {}),
      ...(adjudicated.cancelled ? { cancelled: true } : {}),
    };
  }
  const red = mergeGateFailures(ran, preexisting);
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
      undefined,
      scratchSlot,
    );
    return { kind: "failed" };
  }
  return { kind: "ok", checks: ran, testRuntimesFrom: record.seq };
}

/** Runs (or reuses) merge gates; handles setup, timeout/flake reruns and infra adjudication. */
export async function mergeChecks(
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
        undefined,
        undefined,
        undefined,
        landing.scratchSlot,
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
    landing.scratchSlot,
  );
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
  const failing = mergeGateFailures(checks, preexisting);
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
