/** The merge's gate checks and kept-gate reruns. */

import { ensureWorktreeSetup } from "../../core/checks/setup.js";
import type { CheckResult } from "../../core/checks/types.js";
import { resolveLeasePriority } from "../../core/lease-priority.js";
import { makeCause } from "../cause.js";
import { clearFaultTarget, setupFaultTarget } from "../fault-policy.js";
import {
  advisoryChecks,
  newGateFailures,
  runGates,
  stampAttribution,
} from "../gates.js";
import { markInfraGates, recoverDiskFullChecks } from "../infra-gates.js";
import { fastTierOnly } from "../slow-fast.js";
import { rerunGateSubset } from "../infra-rerun.js";
import { adjudicateInfraChecks } from "../infra-verdict.js";
import { taskArchitect } from "../tasks.js";
import { finishChecks, finishWithInfraError, startChecks } from "../record.js";
import type { Cause, KernelRuntime, StepRecord, TaskFile } from "../types.js";
import { mergeTreeTuple, removeMergeScratches } from "../worktree.js";
import { failMerge, judgedChecks } from "./merge.js";
import type { MergeChecksOutcome, MergePlan } from "./types.js";
import { isInfraCheck } from "../gate-predicates.js";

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
    checks: [...(judged.checks ?? [])],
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
  leasePriority: number,
  mergeNotes?: readonly string[],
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
      leasePriority,
    });
    markInfraGates(ran);
    const recovered = await recoverDiskFullChecks(
      runtime,
      gateCwd,
      ran,
      (targets) =>
        runGates(runtime, gateCwd, {
          ...fastTierOnly(runtime),
          only: targets,
          owner: task.slug,
          leasePriority,
        }),
    );
    ran = recovered.checks;
    if (recovered.ownerOnly) {
      record = await finishChecks(gate, ran, {
        preexisting,
        tree: mergedTree,
      });
      await removeMergeScratches(runtime, scratchSlot);
      return {
        kind: "infra",
        infra: {
          kind: "infra",
          cause: "crash",
          details: recovered.ownerOnly.message,
        },
      };
    }
    if (task.advisory) ran = advisoryChecks(ran);
    ran = await rerunMergeGates(
      runtime,
      meta,
      gateCwd,
      mergedTree,
      ran,
      preexisting,
      leasePriority,
    );
    adjudicated = await adjudicateInfraChecks(
      runtime,
      iteration,
      "merge-checks",
      gateCwd,
      ran,
      preexisting,
      { slug: task.slug, round, lock: false, leasePriority },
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
      mergeNotes,
    );
    return { kind: "failed" };
  }
  return { kind: "ok", checks: ran, testRuntimesFrom: record.seq };
}

/** Runs (or reuses) merge gates; handles setup, flake reruns and infra adjudication. */
export async function mergeChecks(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  round: number,
  landing: MergePlan,
  records: StepRecord[],
  preexisting: ReadonlySet<string>,
  leasePriority?: number,
): Promise<MergeChecksOutcome> {
  const priority = resolveLeasePriority(leasePriority);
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
      await removeMergeScratches(runtime, landing.scratchSlot);
      return {
        kind: "infra",
        infra: {
          kind: "infra",
          cause: "setup",
          details: setup.error ?? "unknown",
        },
      };
    }
  }
  clearFaultTarget(runtime, "setup", setupFaultTarget(runtime));
  return settleMergeChecks(
    runtime,
    task,
    iteration,
    round,
    landing.gateCwd,
    mergedTree,
    preexisting,
    landing.scratchSlot,
    priority,
    landing.mergeNotes,
  );
}

/**
 * Re-runs actionable red merge gates once on the same tree: a flip to green
 * records a `gate-flake`, a repeat red lands on normal adjudication.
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
  leasePriority: number,
): Promise<CheckResult[]> {
  const targets = new Set(
    mergeGateFailures(checks, preexisting)
      .filter((check) => !isInfraCheck(check))
      .map((check) => check.name),
  );
  return rerunGateSubset(runtime, gateCwd, tree, checks, targets, {
    meta,
    leasePriority,
  });
}
