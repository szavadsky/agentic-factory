/**
 * Tree-keyed gate reuse: a recorded run that judged a tree's content speaks for
 * every later run of the same tree, whatever commit or worktree carries it.
 */

import type { CheckResult } from "../core/checks/types.js";
import { CLEANLINESS_CHECK } from "./cleanliness.js";
import {
  isCleanupUnresolved,
  isIncompleteGateEvidence,
  isInfraCheck,
  isStaleGateCheck,
  newGateFailures,
  newRedChecks,
} from "./gates.js";
import { SPIKE_REPORT_CHECK } from "./spike-report.js";
import type { StepRecord } from "./types.js";

/** The per-task cut run record step, tree-keyed like the other gate steps. */
export const CUT_GATES_STEP = "cut-gates";

/** Steps whose record stamps the tree its checks judged. */
const GATE_STEPS: ReadonlySet<string> = new Set([
  "checks",
  "merge-checks",
  "goal-head",
  "baseline",
  CUT_GATES_STEP,
]);

/** A judged gate run and the checks on it that only its tree decides. */
type JudgedRun = { record: StepRecord; checks: CheckResult[] };

/** The latest record of `records`, by record sequence. */
function latest(records: readonly StepRecord[]): StepRecord | undefined {
  return [...records].sort((a, b) => a.seq - b.seq).at(-1);
}

/**
 * The checks a cross-step verdict may carry. Cleanliness reads the base and the
 * integration head and a spike-report check names one task's path, so neither
 * is a function of the tree alone, even when two steps' trees coincide.
 */
function treeChecks(checks: readonly CheckResult[]): CheckResult[] {
  return checks.filter(
    (check) =>
      check.name !== CLEANLINESS_CHECK && check.name !== SPIKE_REPORT_CHECK,
  );
}

/**
 * A recorded run's tree verdict: the tree-scoped checks when they are a verdict
 * on the tree — green against `preexisting` (including inherited reds), or red
 * for a reason of its own. A gate that could not start is no verdict, so a run
 * carrying an infra stop is judged again rather than reused; a run red only on
 * a step-scoped check judged the tree green.
 */
function treeVerdict(
  record: StepRecord,
  preexisting: ReadonlySet<string>,
): CheckResult[] | undefined {
  if (record.endedAt === undefined || record.checks === undefined)
    return undefined;
  const checks = treeChecks(record.checks);
  if (
    checks.some(
      (check) =>
        isInfraCheck(check) ||
        isCleanupUnresolved(check) ||
        isStaleGateCheck(check) ||
        isIncompleteGateEvidence(check),
    )
  )
    return undefined;
  const decided =
    newGateFailures(checks, preexisting).length === 0 ||
    newRedChecks(checks, preexisting).length > 0;
  return decided ? checks : undefined;
}

/** A recorded run's tree-scoped verdict, or undefined when it is not one. */
function judgedRun(
  record: StepRecord,
  preexisting: ReadonlySet<string>,
): JudgedRun | undefined {
  const checks = treeVerdict(record, preexisting);
  return checks === undefined ? undefined : { record, checks };
}

/** The latest script gate run that already judged `tree`. */
export function judgedTree(
  records: readonly StepRecord[],
  tree: string,
  preexisting: ReadonlySet<string>,
): JudgedRun | undefined {
  const judged = records
    .filter(
      (record) =>
        record.actor === "script" &&
        GATE_STEPS.has(record.step) &&
        record.tree === tree,
    )
    .flatMap((record) => {
      const run = judgedRun(record, preexisting);
      return run === undefined ? [] : [run];
    });
  return judged.sort((a, b) => a.record.seq - b.record.seq).at(-1);
}

/**
 * The latest tester run that finished green on `tree` over exactly the slow
 * gates `slowIds` names. A fast-tier or baseline verdict never speaks for the
 * slow tier, and a run another gate set judged is a different verdict.
 */
export function judgedTesterChecks(
  records: readonly StepRecord[],
  tree: string,
  slowIds: ReadonlySet<string>,
): StepRecord | undefined {
  return latest(
    records.filter(
      (record) =>
        record.step === "tester" &&
        record.actor === "script" &&
        record.tree === tree &&
        record.ok === true &&
        record.skipped !== true &&
        record.checks !== undefined &&
        record.checks.length === slowIds.size &&
        record.checks.every(
          (check) =>
            slowIds.has(check.name) &&
            !isInfraCheck(check) &&
            !isCleanupUnresolved(check),
        ),
    ),
  );
}

/**
 * The latest green task-checks run for `slug`/`tree`. The key is the tree, not
 * the commit: the squash commit always differs from the task tip. Only a green
 * verdict is reused — a red one re-runs after an edited fix, while consecutive
 * zero-edit fixes debounce before checks dispatch without a second run.
 */
export function judgedTaskChecks(
  records: readonly StepRecord[],
  slug: string,
  tree: string,
  preexisting: ReadonlySet<string>,
): StepRecord | undefined {
  return latest(
    records.filter((record) => {
      if (
        record.slug !== slug ||
        record.step !== "checks" ||
        record.actor !== "script" ||
        record.tree !== tree ||
        record.ok !== true
      )
        return false;
      const run = judgedRun(record, preexisting);
      return (
        run !== undefined && newRedChecks(run.checks, preexisting).length === 0
      );
    }),
  );
}
