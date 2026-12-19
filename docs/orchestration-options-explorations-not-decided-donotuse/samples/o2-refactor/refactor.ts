/**
 * Option O2 (refactor in place). Type-checks against the kernel's own types
 * (`tsc -p .` here); not wired into the kernel. They show the three consolidations O2
 * consists of, each replacing code that exists today in several copies.
 */
import type { ReduceContext, ReduceState } from "../../../../plugins/software-factory/src/kernel/derive-types.js";

// ---------------------------------------------------------------------------
// 1. One rework entry point. Today eight sites in five files each reset their
//    own subset of flags and set `stepIndex = 0; phase = context.firstStep`:
//    derive-task-verdict.ts:341, derive-task-reject.ts:18,
//    derive-task-decide.ts:165, derive-task-empty-diff.ts:63,
//    derive-task-gates.ts:72, :275, :357, :523.
// ---------------------------------------------------------------------------

type Rework =
  | { cause: "changes"; from: string; round: number }
  | { cause: "gates"; failure: string; red: string[]; lastCall: boolean; merge: boolean }
  | { cause: "cleanliness"; failure: string; red: string[]; lines: string[] }
  | { cause: "sync"; detail: string }
  | { cause: "grant"; merge: boolean };

export function rework(context: ReduceContext, state: ReduceState, r: Rework): void {
  state.gateFix = r.cause === "gates" || r.cause === "grant";
  state.gateLastCall = r.cause === "gates" && r.lastCall;
  state.emptyFixStreak = 0;
  state.cleanlinessRevision = r.cause === "cleanliness";
  state.mergeFix = (r.cause === "gates" || r.cause === "grant") && r.merge;
  state.changesPending = r.cause === "changes";
  state.pendingChecks = null;
  if (r.cause === "gates" || r.cause === "cleanliness") {
    state.gateFailure = r.failure;
    state.gateRed = r.red;
  }
  if (r.cause === "changes") {
    state.round = r.round + 1;
    state.fixSource = { round: state.round, step: r.from };
  }
  // NEW: the target is config, not `context.firstStep`.
  const routes = (context.flow as { routes?: Record<string, string> }).routes ?? {};
  const target = routes[`${"from" in r ? r.from : r.cause}.${r.cause}`] ?? routes.fixTarget ?? context.firstStep;
  state.stepIndex = context.flowIndex.get(target) ?? 0;
  state.phase = target;
}

// ---------------------------------------------------------------------------
// 2. One PM retry loop. Today four copies: pm/ladder.ts:198,
//    pm/routes/steer.ts:109, stall.ts:153, plan-check.ts:312.
// ---------------------------------------------------------------------------

export interface Mode<R> {
  stopping(): boolean;
  stop(): R;
  run(attempt: { alias: string; mandate: string }, failure: string[]): Promise<unknown>;
  validate(turn: unknown): Promise<{ kind: "accept" | "acceptThenStop" | "reject"; reasons?: string[] }>;
  commit(turn: unknown): Promise<R>;
  commitAndStop(turn: unknown): Promise<R>;
  rollback(turn: unknown): Promise<{ exit?: R; reasons: string[] }>;
  exhausted(failure: string[]): R;
}

export async function runLadder<R>(mode: Mode<R>, attempts: { alias: string; mandate: string }[]): Promise<R> {
  let failure: string[] = [];
  for (const attempt of attempts) {
    if (mode.stopping()) return mode.stop();
    const turn = await mode.run(attempt, failure);
    const verdict = await mode.validate(turn);
    if (verdict.kind === "accept") return mode.commit(turn);
    if (verdict.kind === "acceptThenStop") return mode.commitAndStop(turn);
    const rejected = await mode.rollback(turn);
    if (rejected.exit !== undefined) return rejected.exit;
    failure = rejected.reasons;
  }
  return mode.exhausted(failure);
}

// ---------------------------------------------------------------------------
// 3. One checker classification. Today the same question is answered by
//    boundary-checker.ts:80 (checkerRoundRouted, live) and :120
//    (planCheckRouted, from records), plus resume.ts:34 and
//    dispatch-epic-check.ts:86 with their own record filters.
// ---------------------------------------------------------------------------

export type CheckerRound = "work" | "workAndReferral" | "referral" | "baselineExit" | "clean" | "infra";

export function classifyRound(r: {
  verdict: "progress" | "architect";
  status: "checked" | "routed" | "architect" | "exhausted" | "infra";
  continued: string[];
  left: string[];
}): CheckerRound {
  if (r.status === "infra") return "infra";
  if (r.verdict === "architect" || r.status === "exhausted") return "referral";
  if (r.status === "architect") return "baselineExit";
  if (r.continued.length > 0) return r.left.length > 0 ? "workAndReferral" : "work";
  return r.left.length > 0 ? "referral" : "clean";
}
