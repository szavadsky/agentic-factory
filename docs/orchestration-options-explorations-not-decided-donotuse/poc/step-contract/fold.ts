/** Every flow of every leg: one state, one transition per event, no step or flow known by name. */
import type { Decision } from "./contract.js";
import type { Flow, Step } from "./flow.js";

/** What a record means to the flow. Free infra stops never become events. */
export type Event =
  | {
      kind: "turn";
      step: string;
      decision: Decision;
      tree?: string;
      /** The turn says why it changed nothing: a reply, or "this red is not ours". */
      reason?: boolean;
    }
  /** The turn died under the agent; the fault policy has already retried it. */
  | { kind: "crash"; step: string; evidence: string }
  /** The reminders are spent and there is still no usable outcome. */
  | { kind: "no-outcome"; step: string; evidence: string }
  | { kind: "gates"; ok: boolean; tree?: string; evidence?: string }
  /** The goal head does not merge into the task branch: before a turn, or at landing. */
  | { kind: "conflict"; evidence: string }
  | { kind: "merge"; ok: boolean; red?: boolean; evidence?: string };

export interface FlowState {
  at: "turn" | "gates" | "merge" | "done" | "ended" | "held";
  /** Index of the step that runs now, or that reads the gates. */
  step: number;
  /** The running turn answers this, whatever step it is; then the flow goes on at `resume`. */
  trouble?: { kind: "conflict" | "stuck"; resume: number };
  round: number;
  /** Change requests each step already issued. */
  asked: Record<string, number>;
  /** Turns spent on red gates since an agent last judged the work. */
  tries: number;
  /** After this turn the flow lands: gates and merge, no second look. */
  landing: boolean;
  /** A step reported findings that no checker has read yet. */
  findings: boolean;
  tree?: string;
  gatedTree?: string;
  /** The gated tree is red and no judge has accepted that. */
  red: boolean;
  /** The last turn resolved a conflict: the same conflict again is not for that step. */
  resolved: boolean;
  /** The last turn of this step crashed. */
  crashed?: string;
  /** Trees each step has already left. */
  seen: string[];
  /** Why this turn runs, for its prompt. */
  problem?: string;
  /** Why an agent ended the flow. */
  ended?: string;
}

/** `tree` is the one the task branch was cut with. */
export const initial = (tree?: string): FlowState => ({
  tree,
  at: "turn",
  step: 0,
  round: 1,
  asked: {},
  tries: 0,
  landing: false,
  findings: false,
  red: false,
  resolved: false,
  seen: [],
});

/** Whether the running turn must settle: its prompt and schema take no change request. */
export function isLastCall(flow: Flow, s: FlowState): boolean {
  const step = flow.steps[s.step];
  return (
    step?.changes !== undefined && (s.asked[step.id] ?? 0) >= step.changes.max
  );
}

const goTo = (s: FlowState, step: number): void => {
  s.at = "turn";
  s.step = step;
};

/** The step at `index` of the flow's order; none at its end. */
const inOrder = (flow: Flow, index: number): Step | undefined =>
  index < flow.length ? flow.steps[index] : undefined;

/** Moves on to `next`; an ungated tree is gated before a gated step or the merge reads it. */
function advance(flow: Flow, s: FlowState, next: number): void {
  while (flow.steps[next]?.when === "findings" && !s.findings) next += 1;
  const reader = inOrder(flow, next);
  s.step = next;
  const ungated = flow.lands && s.tree !== s.gatedTree;
  if (ungated && (reader?.output.gated ?? true)) s.at = "gates";
  else if (reader) s.at = "turn";
  else if (s.red) stuck(flow, s, "the gates stay red", next);
  else s.at = flow.lands ? "merge" : "done";
}

/** Nobody else can go on: the step config names for this decides. */
function stuck(flow: Flow, s: FlowState, why: string, resume: number): void {
  s.problem = why;
  const undecided = s.trouble?.kind === "stuck";
  s.trouble = { kind: "stuck", resume };
  if (flow.stuck === undefined || undecided) s.at = "held";
  else goTo(s, flow.stuck);
}

/** The first repair of a landing merges without a second look; the next one is judged again. */
function raiseRed(flow: Flow, s: FlowState, why: string): void {
  if (s.step >= flow.length) s.landing = !s.landing;
  if (s.tries >= flow.tries) return stuck(flow, s, why, s.step);
  s.tries += 1;
  s.problem = why;
  goTo(s, flow.repairer);
}

function settle(
  flow: Flow,
  s: FlowState,
  index: number,
  step: Step,
  e: Extract<Event, { kind: "turn" }>,
): void {
  const { decision, tree } = e;
  const edited = step.git === "write" && tree !== undefined && tree !== s.tree;
  const { trouble } = s;
  s.trouble = undefined;
  // A worker, not a judge or a step for trouble, owes progress or a reason.
  const owes =
    step.git === "write" && !step.output.judges && !trouble && !e.reason;
  const left = `${step.id} ${tree ?? s.tree}`;
  const repeated = owes && s.seen.includes(left);
  if (edited) s.tree = tree;
  if (step.git === "write") s.seen.push(left);
  s.problem = undefined;
  if (trouble?.kind !== "stuck") s.resolved = trouble !== undefined;
  if (decision.kind === "end") {
    s.ended = decision.why;
    s.at = "ended";
    return;
  }
  if (decision.kind === "changes" || trouble?.kind === "stuck") s.tries = 0;
  if (decision.kind === "changes") {
    s.asked[step.id] = (s.asked[step.id] ?? 0) + 1;
    s.round += 1;
    s.landing = false;
    s.findings = false;
    const to = flow.steps.findIndex((other) => other.id === step.changes?.to);
    return goTo(s, to < 0 ? flow.repairer : to);
  }
  const next = trouble?.resume ?? (s.landing ? flow.length : index + 1);
  if (repeated) return stuck(flow, s, "a tree this step left before", next);
  if (owes && step.output.edits && !edited)
    return stuck(flow, s, "the turn changed nothing", next);
  s.findings = decision.findings === true || (s.findings && !step.when);
  // A judge that passes the tree it was shown accepts its red gates.
  if (!edited && step.output.judges) s.red = false;
  advance(flow, s, next);
}

export function apply(flow: Flow, s: FlowState, e: Event): void {
  if (e.kind === "turn" || e.kind === "crash" || e.kind === "no-outcome") {
    const index = flow.steps.findIndex((step) => step.id === e.step);
    const step = flow.steps[index];
    if (!step) return;
    const again = s.crashed === e.step;
    s.crashed = e.kind === "crash" && !again ? e.step : undefined;
    if (e.kind === "turn") settle(flow, s, index, step, e);
    // The first crash runs the same step again.
    else if (s.crashed !== undefined) return;
    else if (step.optional) advance(flow, s, index + 1);
    else stuck(flow, s, e.evidence, s.trouble?.resume ?? index);
  } else if (e.kind === "gates") {
    s.gatedTree = s.tree = e.tree ?? s.tree;
    s.red = !e.ok;
    // The repairer answers a red gate first; a judge reads what stays red.
    const judge = inOrder(flow, s.step) && s.tries >= flow.tries;
    if (e.ok || judge) advance(flow, s, s.step);
    else raiseRed(flow, s, e.evidence ?? "the gates are red");
  } else if (e.kind === "conflict") {
    if (s.resolved || flow.conflict === undefined)
      return stuck(flow, s, e.evidence, s.step);
    s.problem = e.evidence;
    s.trouble = { kind: "conflict", resume: s.step };
    goTo(s, flow.conflict);
  } else if (e.ok) s.at = "done";
  else if (e.red) raiseRed(flow, s, e.evidence ?? "the merged gates are red");
  else stuck(flow, s, e.evidence ?? "the merge failed", s.step);
}
