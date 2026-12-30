import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeFileSync } from "../../src/core/fs-retry.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import {
  type FakeHarness,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import type {
  Action,
  KernelRuntime,
  TaskFile,
} from "../../src/kernel/types.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { deriveState } from "./helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

let counterSeq = 0;

/** Unique flag file a flake gate toggles; outside every worktree. */
export function freshCounter(): string {
  counterSeq += 1;
  return path.join(os.tmpdir(), `kept-land-flake-${process.pid}-${counterSeq}`);
}

export function rmCounter(counter: string): void {
  if (fs.existsSync(counter)) removeFileSync(counter);
}

/**
 * A gate that stays green on task branches and runs `body` only in merge
 * scratch, where HEAD is the squash commit. Lets a test park on a red
 * merged result and decide what the boundary re-run sees.
 */
export function mergeOnlyGate(slug: string, body: string): string {
  return `if git log -1 --format=%s | grep -q "^factory: merge ${slug}$"; then ${body}; fi; exit 0`;
}

/**
 * A merge-gate body that reds the first `reds` merge runs, then stays
 * green.
 */
export function flakeRedTimes(counter: string, reds: number): string {
  return `n=$(cat ${shellQuote(counter)} 2>/dev/null || echo 0); if [ "$n" -lt ${reds} ]; then echo $((n + 1)) > ${shellQuote(counter)}; echo flake-red-$n; exit 1; fi; exit 0`;
}

/**
 * A merge-gate body that reds the two dispatch merge runs (two gate runs each:
 * initial plus the normal-landing flake retry), then stays green. Dispatch
 * allows one gate fix: the first red merge sends the fix, the second parks,
 * and the boundary re-run sees green.
 */
export function flakeRedDispatch(counter: string): string {
  return flakeRedTimes(counter, 4);
}

function planFor(slugs: string[]): string {
  return `# Milestone 1\n\n${slugs.map((slug) => `## ${slug}\nDo ${slug}.\n`).join("\n")}`;
}

export function writePlan(runtime: KernelRuntime, slugs: string[]): void {
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "plan.md"),
    planFor(slugs),
    "utf8",
  );
}

export function scriptContinueBoundary(
  harness: FakeHarness,
  runtime: KernelRuntime,
): void {
  harness.script((req, ctx) => {
    fs.appendFileSync(
      path.join(runtime.store.goalDir, "plan.md"),
      "\n## architect edit\n",
      "utf8",
    );
    ctx.writeOutcome(outcome({ summary: "continue", decision: "continue" }));
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "tasks unchanged" }));
    return fakeTurnResult(req);
  });
}

export function scriptImplementApprove(
  harness: FakeHarness,
  file: string,
  content: string,
): void {
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, file), content, "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "implemented",
        changeSummary: `add ${file}`,
      }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "approved",
        verdict: "approve",
        changeSummary: `add ${file}`,
      }),
    );
    return fakeTurnResult(req);
  });
}

/**
 * Runs the task's scripted steps, then lands a concurrent commit: the head
 * moves after the branch checks ran, so the squash tree differs from the
 * checked tree and the merge gates run instead of being skipped. The landing
 * happens between turns: a commit during a turn is a containment refusal.
 */
/** Lands another commit on the goal head under the task branch. */
async function landConcurrent(
  runtime: KernelRuntime,
  repo: TmpRepo,
  name = "concurrent.txt",
): Promise<void> {
  const checkout = runtime.paths.goalCheckout;
  fs.writeFileSync(path.join(checkout, name), `${name}\n`, "utf8");
  repo.git(["add", name], { cwd: checkout });
  repo.git(["commit", "-m", `concurrent landing ${name}`], { cwd: checkout });
}

export async function implementThenLand(
  runtime: KernelRuntime,
  file: TaskFile,
  steps: string[],
  repo: TmpRepo,
): Promise<void> {
  for (const step of steps) {
    const state = await deriveState(runtime);
    const action: Action = { kind: "step", slug: file.slug, step, round: 1 };
    await executeTaskAction(runtime, file, action, 1, state.tasks[file.slug]!);
  }
  await landConcurrent(runtime, repo);
}

/**
 * Drives the first red merge and its gate-fix turn, then lands another
 * commit on the goal head. The next merge judges a tree the fix turn's checks
 * did not see, which is the wave-end kept-land case a pre-turn sync cannot
 * absorb.
 */
export async function mergeFixThenLand(
  runtime: KernelRuntime,
  file: TaskFile,
  repo: TmpRepo,
  later = "concurrent-later.txt",
): Promise<void> {
  const before = await deriveState(runtime);
  await executeTaskAction(
    runtime,
    file,
    { kind: "merge", slug: file.slug },
    1,
    before.tasks[file.slug]!,
  );
  const fix = (await deriveState(runtime)).tasks[file.slug]!;
  await executeTaskAction(
    runtime,
    file,
    { kind: "step", slug: file.slug, step: fix.phase, round: fix.round },
    1,
    fix,
  );
  await landConcurrent(runtime, repo, later);
}
export { deriveState as stateOf } from "./helpers.js";

/**
 * A steward turn that repairs nothing: it leaves the merged result as red as it
 * found it, so the attempt holds with a pointer instead of landing.
 */
export function scriptStewardNoRepair(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "steward found no repair" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "steward" }) },
  );
}
