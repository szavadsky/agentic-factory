/** Today's records as flow events, and the two worktree rules a step declares. */
import { existsSync } from "node:fs";
import path from "node:path";
import {
  formatCause,
  isTimeoutOrCrashStop,
} from "../../../../plugins/software-factory/src/kernel/cause.js";
import { hasOutcomeDecision } from "../../../../plugins/software-factory/src/kernel/task-ending.js";
import type { StepRecord } from "../../../../plugins/software-factory/src/kernel/types.js";
import type { Flow, Step } from "./flow.js";
import { apply, initial, type Event, type FlowState } from "./fold.js";

export function eventOf(flow: Flow, rec: StepRecord): Event | undefined {
  if (!rec.endedAt) return undefined;
  const evidence = rec.cause ? formatCause(rec.cause) : `${rec.step} failed`;
  const ok = rec.ok === true;
  const infra = rec.stop?.kind === "infra";
  switch (rec.step) {
    case "checks":
      return infra
        ? undefined
        : { kind: "gates", ok, tree: rec.tree, evidence };
    case "sync":
      return { kind: "conflict", evidence };
    case "merge":
    case "finish":
      if (infra) return undefined;
      if (rec.cause?.kind === "conflict") return { kind: "conflict", evidence };
      return { kind: "merge", ok, red: rec.cause?.kind === "gates", evidence };
  }
  const step = flow.steps.find((other) => other.id === rec.step);
  if (!step) return undefined;
  const { outcome } = rec;
  if (outcome && hasOutcomeDecision(outcome)) {
    const answers = [
      ...(outcome.replies ?? []),
      ...(outcome.gateAdjudications ?? []),
    ];
    return {
      kind: "turn",
      step: step.id,
      decision: step.output.decide(outcome),
      tree: rec.tree,
      reason: answers.length > 0,
    };
  }
  if (isTimeoutOrCrashStop(rec.stop))
    return { kind: "crash", step: step.id, evidence };
  return infra ? undefined : { kind: "no-outcome", step: step.id, evidence };
}

export function foldFlow(
  flow: Flow,
  records: readonly StepRecord[],
  tree?: string,
): FlowState {
  const state = initial(tree);
  for (const rec of records) {
    const event = eventOf(flow, rec);
    if (event) apply(flow, state, event);
  }
  return state;
}

/** Required files the turn did not leave: the text of the runner's one reminder. */
export const missingFiles = (step: Step, folder: string): string[] =>
  (step.files ?? []).filter((file) => !existsSync(path.join(folder, file)));

/** The end of a turn: `write` commits the worktree, `read` drops what it left. */
export async function settleWorktree(step: Step, cwd: string): Promise<void> {
  const git = (...args: string[]) => Bun.$`git ${args}`.cwd(cwd).quiet();
  if (step.git === "write") {
    await git("add", "-A");
    await git("commit", "--allow-empty", "-m", step.id);
  } else {
    await git("reset", "--hard");
    await git("clean", "-fd");
  }
}
