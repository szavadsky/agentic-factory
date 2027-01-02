/**
 * The turn's prompt vars: the step's facts, the resolve ask, the range and
 * the last-call lines.
 */
import { depFindingsText } from "./dep-findings.js";
import {
  firstBase,
  promptVars,
  resumeNote,
  revisionBase,
} from "./flow-context.js";
import { pendingPaths, resolveMergeTargets } from "./flow-pending.js";
import { acceptanceBase } from "./flow-range.js";
import type { StepRun } from "./flow-state.js";
import { mergeConflictAsk, resolveVars } from "./merge-conflict.js";
import {
  isLastStoppedTaskSettlerCall,
  stoppedTaskSettlerCallLimit,
  stoppedTaskSettlerStep,
} from "./pending-signal.js";
import {
  isAcceptanceStep,
  isLastReviewCall,
  launchCounts,
  reviewRoundLimit,
} from "./review.js";
import { deriveForRuntime } from "./runtime-derive.js";
import { taskFitText } from "./task-fit.js";
import { milestoneLimitsText } from "./task-milestones.js";
import { headSha, integrationHead } from "./worktree.js";

/** The prompt vars: the step's facts, the resolve ask, the range and the last-call lines. */
export async function buildVars(run: StepRun): Promise<void> {
  const { runtime, task, state, step, flow, ensured } = run;
  const tasks = await runtime.store.listTasks();
  const vars = promptVars(
    runtime,
    task,
    ensured.path,
    run.records,
    state.round,
    flow,
    state,
    step.id,
    ensured.repos,
    tasks,
  );
  // A sibling-only resolve step has no primary conflict: the resolve vars
  // name the siblings' merges instead.
  const resolving =
    run.resolve ??
    (run.resolveStep && run.pendingResolve
      ? {
          head: run.pendingResolve[0]!.head,
          conflicts: pendingPaths(run, run.pendingResolve),
        }
      : undefined);
  const targets = resolving ? resolveMergeTargets(run) : undefined;
  if (resolving) {
    Object.defineProperties(
      vars,
      Object.getOwnPropertyDescriptors(
        resolveVars(
          runtime,
          ensured.path,
          ensured.branch,
          resolving.head,
          resolving.conflicts,
          run.records,
          ensured.repos,
          undefined,
          { fastGatesOnly: true, ...(targets ? { targets } : {}) },
        ),
      ),
    );
  }
  vars.task_fit = taskFitText(
    task,
    tasks,
    deriveForRuntime(runtime, tasks, run.records).tasks,
  );
  vars.dep_findings =
    task.deps.length === 0
      ? ""
      : await depFindingsText(
          runtime.store,
          runtime.paths.repoRoot,
          run.records,
          task,
          tasks,
          runtime.configs.process.flows,
        );
  vars.milestone_limits = await milestoneLimitsText(runtime, task);
  await setRangeVars(run, vars);
  setLastCallVars(run, vars);
  setResumeNote(run, vars);
  setResolveAsk(run, vars);
  run.vars = vars;
}

/** The range the turn judges: the task's own delta, or the prior step's commit on a resumed acceptance. */
async function setRangeVars(run: StepRun, vars: Record<string, string>) {
  const { task, step } = run;
  run.baseHash = run.amendedFirstTurn
    ? run.startPoint
    : (revisionBase(run.records, task.slug, task.revision) ??
      firstBase(run.records, task.slug) ??
      run.startPoint);
  vars.base_hash = run.baseHash;
  vars.head_hash = await headSha(run.ensured.path);
  if (!isAcceptanceStep(step)) return;
  const goalHead = await integrationHead(run.runtime);
  // The acceptance judges the task's own delta: a sync that merged a moved
  // goal head must not put the sibling files it brought into the range.
  vars.base_hash = await acceptanceBase(run, run.baseHash, goalHead);
}

/** The conflict and settler roles of a turn at a step that may be shared. */
export function turnRole(run: StepRun): "general" | "settler" | undefined {
  if (run.state.resolving === true) return "general";
  return run.state.pendingSignal !== undefined &&
    run.step.id === stoppedTaskSettlerStep(run.flow).id
    ? "settler"
    : undefined;
}

/** The settler's or acceptance's call budget and last-call flag, or the gate fix's last call. */
function setLastCallVars(run: StepRun, vars: Record<string, string>): void {
  const { step, state } = run;
  // A settler turn spends the settler's calls, whatever its step delivers on
  // an ordinary turn; an acceptance turn counts its own change requests.
  if (turnRole(run) === "settler") {
    const priorCalls = state.settlerCalls ?? 0;
    run.lastCall = isLastStoppedTaskSettlerCall(run.flow, priorCalls);
    vars.round = String(priorCalls + 1);
    vars.max_rounds = String(stoppedTaskSettlerCallLimit(run.flow));
    vars.last_call = String(run.lastCall);
    return;
  }
  const acceptance = isAcceptanceStep(step);
  run.lastCall =
    acceptance &&
    isLastReviewCall(
      step,
      launchCounts(state.launches, step.id).changeRequests,
    );
  if (acceptance) {
    vars.max_rounds = String(reviewRoundLimit(step));
    vars.last_call = String(run.lastCall);
  } else if (state.gateFix && state.gateLastCall) {
    vars.last_call = "true";
  }
}

/**
 * A trivial turn still works in the front's session cwd, so its note names the
 * absolute worktree; a relaunched turn continues its own worktree and only
 * needs the branch and the assess-first ask.
 */
function setResumeNote(run: StepRun, vars: Record<string, string>): void {
  const existing = vars.resume_note;
  if (run.trivial && run.session) {
    vars.resume_note = resumeNote(run.runtime.prompts, "trivial", {
      branch: run.ensured.branch,
      worktree: run.ensured.path,
      worktrees: vars.worktrees,
      sessionCwd: run.session.cwd,
      remedy: run.relaunchRemedy,
    });
  } else if (run.relaunch) {
    vars.resume_note = resumeNote(run.runtime.prompts, "relaunch", {
      branch: run.ensured.branch,
      remedy: run.relaunchRemedy,
    });
  }
  if (existing && vars.resume_note !== existing) {
    vars.resume_note = `${vars.resume_note}; ${existing}`;
  }
}

function setResolveAsk(run: StepRun, vars: Record<string, string>): void {
  if (!run.pendingResolve) return;
  const ask = run.pendingResolve
    .map((pending) =>
      mergeConflictAsk(
        run.runtime.prompts,
        pending.head,
        pendingPaths(run, [pending]),
      ),
    )
    .join("\n\n");
  vars.findings = vars.findings ? `${ask}\n\n${vars.findings}` : ask;
}
