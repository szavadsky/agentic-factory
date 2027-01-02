/** Kept-branch landing: red gates, candidates and their records. */

import { git } from "../../core/git/exec.js";
import { errorMessage } from "../../core/text.js";
import { makeCause } from "../cause.js";
import { reviewOutput } from "../output-kind.js";
import { scriptMeta } from "../record.js";
import { bySeq } from "../record-time.js";
import { deriveForRuntime } from "../runtime-derive.js";
import { taskArchitect } from "../tasks.js";
import type {
  KernelRuntime,
  RecordEnd,
  StepRecord,
  TaskFile,
  TaskState,
} from "../types.js";
import {
  branchExists,
  MERGE_SCRATCH_SLOTS,
  taskBranchName,
} from "../worktree.js";
import { mergeTask } from "./merge-task.js";
import type { KeptLandResult } from "./types.js";

const STOPPING_ENDING_CAUSES: ReadonlySet<string> = new Set([
  "blocked",
  "moot",
  "do-not-integrate",
  "failed",
  "refused",
]);

/**
 * A red that already proved itself deterministic on this branch tip: two
 * merge-gate runs since the last productive agent turn failed the same gates.
 * Head moves and flake re-runs cannot cure it, so kept-land skips it before any
 * attempt and records the skip. The anchor is the agent's turn, not the ref:
 * a pre-check sync can commit a kernel merge on top of it.
 */
function deterministicRed(records: StepRecord[], slug: string): boolean {
  const tipSeq = records
    .filter(
      (r) =>
        r.slug === slug &&
        r.actor === "agent" &&
        r.endedAt &&
        // A verdict turn (a review, or the settler the kernel raises) reads
        // the tip; it never moves it, so it is not the anchor the reds date
        // from.
        reviewOutput.verdictOf(r.outcome) === undefined,
    )
    .sort(bySeq)
    .at(-1)?.seq;
  if (tipSeq === undefined) return false;
  const reds = records
    .filter(
      (r) =>
        r.slug === slug &&
        r.step === "merge-checks" &&
        r.endedAt &&
        r.ok === false &&
        r.seq > tipSeq,
    )
    .sort(bySeq);
  if (reds.length < 2) return false;
  const names = (record: StepRecord): string =>
    (record.checks ?? [])
      .filter((check) => !check.ok)
      .map((check) => check.name)
      .sort()
      .join("\0");
  const previous = names(reds.at(-2)!);
  return previous !== "" && previous === names(reds.at(-1)!);
}

/** True when every first-parent commit from `from` to `to` is a recorded sync merge. */
async function kernelAdvanceOnly(
  runtime: KernelRuntime,
  records: StepRecord[],
  slug: string,
  from: string,
  to: string,
): Promise<boolean> {
  if (from === "" || to === "") return false;
  if (from === to) return true;
  const reachable = await git(
    runtime.paths.repoRoot,
    ["merge-base", "--is-ancestor", from, to],
    { allowFail: true },
  );
  if (reachable.code !== 0) return false;
  const list = await git(
    runtime.paths.repoRoot,
    ["rev-list", "--first-parent", `${from}..${to}`],
    { allowFail: true },
  );
  if (list.code !== 0) return false;
  const walked = list.stdout
    .split("\n")
    .map((commit) => commit.trim())
    .filter(Boolean);
  if (walked.length === 0) return false;
  const advances = new Set(
    records
      .filter(
        (r) =>
          r.slug === slug && r.step === "base-advance" && r.endedAt && r.commit,
      )
      .map((r) => r.commit!),
  );
  return walked.every((commit) => advances.has(commit));
}

/**
 * Whether the parked kept branch still carries reviewable work: an approve
 * covering the agent's head commit, or green branch checks on the agent's tree
 * under a review-less flow. A later agent commit voids it; a kernel sync merge
 * on top (recorded as a base advance) does not. Review rejections never
 * qualify; a deterministic red is the caller's skip to record.
 */
async function qualifiesForKeptLand(
  runtime: KernelRuntime,
  task: TaskFile,
  records: StepRecord[],
  tip: string,
  verdictEdit: TaskState["verdictEdit"],
): Promise<boolean> {
  const flows = runtime.configs.process.flows;
  const flow = flows[task.flow];
  if (!flow) return false;
  const ended = records.filter((r) => r.slug === task.slug && r.endedAt);
  // A verdict turn's unjudged delta never qualifies its branch for landing.
  if (verdictEdit) return false;
  // A reviewer confirming a stopping ending agrees with the ending, not landing.
  const park = ended
    .filter((record) => record.step === "park")
    .sort(bySeq)
    .at(-1);
  if (park?.cause !== undefined && STOPPING_ENDING_CAUSES.has(park.cause.kind))
    return false;
  const reviewId = flow.steps.find((step) => step.review)?.id;
  if (reviewId) {
    const latest = ended
      .filter((r) => r.actor === "agent" && r.step === reviewId)
      .sort(bySeq)
      .at(-1);
    if (!latest || reviewOutput.verdictOf(latest.outcome) !== "approve")
      return false;
    const stoppedAfterReview = ended.some(
      (r) =>
        r.step === "park" &&
        r.seq > latest.seq &&
        r.cause !== undefined &&
        STOPPING_ENDING_CAUSES.has(r.cause.kind),
    );
    if (stoppedAfterReview) return false;
    return kernelAdvanceOnly(
      runtime,
      records,
      task.slug,
      latest.commit ?? "",
      tip,
    );
  }
  const latest = ended
    .filter(
      (r) =>
        r.actor === "agent" && reviewOutput.verdictOf(r.outcome) === undefined,
    )
    .sort(bySeq)
    .at(-1);
  if (!latest?.commit) return false;
  if (
    !(await kernelAdvanceOnly(runtime, records, task.slug, latest.commit, tip))
  )
    return false;
  const agentTree = latest.tree;
  if (agentTree === undefined) return false;
  return ended.some(
    (r) =>
      r.step === "checks" &&
      r.ok === true &&
      r.tree !== undefined &&
      r.tree === agentTree,
  );
}

/** The `kept-land` record meta for one task. */
function keptLandMeta(
  iteration: number,
  task: TaskFile,
  round: number,
): Parameters<KernelRuntime["store"]["appendRecord"]>[0] {
  return scriptMeta(iteration, "kept-land", {
    slug: task.slug,
    round,
    architect: taskArchitect(task),
  });
}

async function recordKeptLand(
  runtime: KernelRuntime,
  iteration: number,
  task: TaskFile,
  round: number,
  end: RecordEnd,
): Promise<void> {
  await runtime.store.appendRecord(keptLandMeta(iteration, task, round), end);
}

/** The last merge attempt this iteration; a kept-land attempt is final. */
function lastMergeAttempt(
  records: readonly StepRecord[],
  slug: string,
  iteration: number,
): StepRecord | undefined {
  return records
    .filter(
      (r) =>
        r.slug === slug &&
        r.iteration === iteration &&
        (r.step === "merge" || r.step === "kept-land") &&
        r.endedAt,
    )
    .sort(bySeq)
    .at(-1);
}

/** A failed merge leaves one kept-land record carrying its cause. */
async function recordKeptLandFailure(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  round: number,
  merge: StepRecord,
): Promise<void> {
  const records = await runtime.store.listRecords();
  if (
    records.some(
      (r) =>
        r.slug === task.slug &&
        r.step === "kept-land" &&
        r.iteration === iteration,
    )
  ) {
    return;
  }
  await recordKeptLand(runtime, iteration, task, round, {
    ok: false,
    cause:
      merge.cause ??
      makeCause("merge-failed", "merge failed with no recorded cause"),
  });
}

/** Merges one approved kept branch, recording the landing or the failure. */
async function landKeptTask(
  runtime: KernelRuntime,
  task: TaskFile,
  iteration: number,
  state: TaskState,
  tip: string,
): Promise<"landed" | "failed"> {
  try {
    await mergeTask(runtime, task, iteration, state);
  } catch (err) {
    await recordKeptLand(runtime, iteration, task, state.round, {
      ok: false,
      cause: makeCause("merge-failed", errorMessage(err)),
    });
    return "failed";
  }
  const records = await runtime.store.listRecords();
  const finish = records
    .filter(
      (r) =>
        r.slug === task.slug &&
        r.step === "finish" &&
        r.ok === true &&
        r.iteration === iteration,
    )
    .sort(bySeq)
    .at(-1);
  if (finish) {
    await recordKeptLand(runtime, iteration, task, state.round, {
      ok: true,
      cause: makeCause(
        "note",
        `approved ${tip} already on the head; finished without a merge`,
      ),
    });
    return "landed";
  }
  const merge = records
    .filter((r) => r.slug === task.slug && r.step === "merge" && r.endedAt)
    .sort(bySeq)
    .at(-1);
  if (!merge || merge.iteration !== iteration) return "failed";
  if (merge.ok !== true) {
    await recordKeptLandFailure(runtime, task, iteration, state.round, merge);
    return "failed";
  }
  await recordKeptLand(runtime, iteration, task, state.round, {
    ok: true,
    commit: merge.commit,
    cause: makeCause("note", `approved ${tip} landed as ${merge.commit}`),
  });
  return "landed";
}

/** Whether a parked task is a kept-land candidate this wave. */
function keptLandCandidate(
  task: TaskFile,
  state: TaskState | undefined,
  continued: ReadonlySet<string>,
): boolean {
  return (
    state !== undefined &&
    state.status === "parked" &&
    task.kind === "development" &&
    !continued.has(task.slug)
  );
}

/**
 * R10: a kept green branch lands without a new task and without an agent
 * turn. Every parked task whose kept branch still carries its approve (or
 * green checks under a review-less flow) gets one merge attempt at each landing
 * point — the wave end first, the boundary last — and a conflict or a repeated
 * red leaves it parked for the steward. Deterministic reds are skipped before
 * the attempt. A landing, a failed attempt and a deterministic-red skip each
 * write a `kept-land` record: the landing has no task flow records of its own,
 * and the evidence needs one. Spikes never land (their product is the finding,
 * not a merge), and neither does a `base` another task continues: the
 * continuation already carries the work, and PM validation reads a landed base
 * as a broken continuation.
 */
export async function runKeptLand(
  runtime: KernelRuntime,
  iteration: number,
): Promise<KeptLandResult> {
  const landed: string[] = [];
  const attempted: string[] = [];
  const tasks = await runtime.store.listTasks();
  const continued = new Set(
    tasks.map((task) => task.base).filter((base): base is string => !!base),
  );
  // Every read below is per-slug (candidate state, last merge,
  // deterministic red, qualification), so one snapshot serves the whole
  // pass instead of a re-read and re-derive per task; a candidate's own
  // landing records are re-read fresh inside `landKeptTask`/`mergeTask`
  // where they matter.
  const records = await runtime.store.listRecords();
  const derived = deriveForRuntime(runtime, tasks, records).tasks;
  const sorted = [...tasks].sort((a, b) => a.slug.localeCompare(b.slug));
  // Candidates in a batch prepare concurrently, bounded by the
  // merge-scratch slots their preparations claim; publication still
  // serializes inside `mergeTask`.
  for (let at = 0; at < sorted.length; at += MERGE_SCRATCH_SLOTS) {
    const batch = sorted.slice(at, at + MERGE_SCRATCH_SLOTS);
    const outcomes = await Promise.all(
      batch.map(async (task) => {
        const taskState = derived[task.slug];
        if (!taskState || !keptLandCandidate(task, taskState, continued)) {
          return { attempted: false, landed: false };
        }
        const lastMerge = lastMergeAttempt(records, task.slug, iteration);
        if (lastMerge?.ok === true || lastMerge?.step === "kept-land") {
          return { attempted: false, landed: false };
        }
        const branch = taskBranchName(runtime, task.slug);
        if (!(await branchExists(runtime, branch))) {
          await recordKeptLand(runtime, iteration, task, taskState.round, {
            ok: false,
            cause: makeCause(
              "merge-failed",
              `branch "${branch}" does not exist`,
            ),
          });
          return { attempted: true, landed: false };
        }
        const tip = (
          await git(runtime.paths.repoRoot, ["rev-parse", branch])
        ).stdout.trim();
        if (
          !(await qualifiesForKeptLand(
            runtime,
            task,
            records,
            tip,
            taskState.verdictEdit,
          ))
        ) {
          return { attempted: false, landed: false };
        }
        if (deterministicRed(records, task.slug)) {
          await recordKeptLand(runtime, iteration, task, taskState.round, {
            ok: true,
            cause: makeCause("note", "skipped: deterministic-red"),
          });
          return { attempted: true, landed: false };
        }
        const wasLanded =
          (await landKeptTask(runtime, task, iteration, taskState, tip)) ===
          "landed";
        return { attempted: true, landed: wasLanded };
      }),
    );
    outcomes.forEach((outcome, index) => {
      if (outcome.attempted) attempted.push(batch[index]!.slug);
      if (outcome.landed) landed.push(batch[index]!.slug);
    });
  }
  return { landed, attempted };
}
