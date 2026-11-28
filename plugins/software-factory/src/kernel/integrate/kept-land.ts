/** Kept-branch landing: red gates, candidates and their records. */

import { git } from "../../core/git/exec.js";
import { makeCause } from "../cause.js";
import { derive } from "../derive.js";
import { DEFAULT_FLOWS } from "../derive-task.js";
import { scriptMeta } from "../record.js";
import { taskArchitect } from "../tasks.js";
import type {
  KernelRuntime,
  RecordEnd,
  StepRecord,
  TaskFile,
  TaskState,
} from "../types.js";
import { branchExists, taskBranchName } from "../worktree.js";
import { bySeq } from "../record.js";
import { causeOf } from "./merge.js";
import { mergeTask } from "./merge-checks.js";
import type { KeptLandResult } from "./types.js";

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
        // A verdict turn (a review, or the decider the kernel raises) reads
        // the tip; it never moves it, so it is not the anchor the reds date
        // from.
        r.outcome?.verdict === undefined,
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
): Promise<boolean> {
  const flows = runtime.configs.process.flows;
  const flow =
    flows[task.flow] ??
    DEFAULT_FLOWS[task.flow] ??
    DEFAULT_FLOWS["implement-review"]!;
  const ended = records.filter((r) => r.slug === task.slug && r.endedAt);
  const reviewId = flow.steps.find((step) => step.review)?.id;
  if (reviewId) {
    const latest = ended
      .filter((r) => r.actor === "agent" && r.step === reviewId)
      .sort(bySeq)
      .at(-1);
    if (!latest || latest.outcome?.verdict !== "approve") return false;
    return kernelAdvanceOnly(
      runtime,
      records,
      task.slug,
      latest.commit ?? "",
      tip,
    );
  }
  const latest = ended
    .filter((r) => r.actor === "agent" && r.outcome?.verdict === undefined)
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
    await mergeTask(runtime, task, iteration, state, { keptLand: true });
  } catch (err) {
    await recordKeptLand(runtime, iteration, task, state.round, {
      ok: false,
      cause: makeCause("merge-failed", causeOf(err)),
    });
    return "failed";
  }
  const merge = (await runtime.store.listRecords())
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
  for (const task of [...tasks].sort((a, b) => a.slug.localeCompare(b.slug))) {
    const records = await runtime.store.listRecords();
    const taskState = derive(tasks, records, runtime.configs.process.flows)
      .tasks[task.slug];
    if (!taskState || !keptLandCandidate(task, taskState, continued)) continue;
    const lastMerge = lastMergeAttempt(records, task.slug, iteration);
    if (lastMerge?.ok === true || lastMerge?.step === "kept-land") continue;
    const branch = taskBranchName(runtime, task.slug);
    if (!(await branchExists(runtime, branch))) {
      attempted.push(task.slug);
      await recordKeptLand(runtime, iteration, task, taskState.round, {
        ok: false,
        cause: makeCause("merge-failed", `branch "${branch}" does not exist`),
      });
      continue;
    }
    const tip = (
      await git(runtime.paths.repoRoot, ["rev-parse", branch])
    ).stdout.trim();
    if (!(await qualifiesForKeptLand(runtime, task, records, tip))) continue;
    if (deterministicRed(records, task.slug)) {
      attempted.push(task.slug);
      await recordKeptLand(runtime, iteration, task, taskState.round, {
        ok: true,
        cause: makeCause("note", "skipped: deterministic-red"),
      });
      continue;
    }
    attempted.push(task.slug);
    if (
      (await landKeptTask(runtime, task, iteration, taskState, tip)) ===
      "landed"
    ) {
      landed.push(task.slug);
    }
  }
  return { landed, attempted };
}
