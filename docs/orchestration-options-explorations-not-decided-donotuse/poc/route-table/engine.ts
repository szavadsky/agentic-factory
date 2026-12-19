/**
 * Route-table task engine: records classify to `{ step, outcome }` and one
 * lookup + one transition function fold them. Rewinds all go through
 * `rework`; budgets are routes; non-route behavior is a named rule in rules.ts.
 */
import type {
  ReviewVerdict,
  TaskKind,
} from "../../../../plugins/software-factory/src/kernel/types.js";
import { rules } from "./rules.js";

export type Target =
  | "next"
  | "resume"
  | "decide"
  | "park"
  | "pm"
  | "done"
  | "finish"
  | "none"
  | (string & {});

export interface Bounded {
  to: Target;
  /** Budget charged; default: the step that produced the outcome. */
  charge?: string;
  /** Credit; default: the charged step's `changeRequests` (2). */
  max?: number;
  spent: Target;
}

export interface RuleRoute {
  rule: string;
  to?: Target;
  max?: number;
  spent?: Target;
}

export interface RouteParams {
  rule?: string;
  to?: Target;
  max?: number;
  spent?: Target;
}

export type Route = Target | Bounded | RuleRoute;

export interface FlowStep {
  id: string;
  qa?: boolean;
  review?: boolean;
  adjudicate?: "last" | "all";
  changeRequests?: number;
}

export interface FlowRoutes {
  fixTarget?: string;
  [key: string]: Route | RouteParams | undefined;
}

export interface Flow {
  steps: FlowStep[];
  routes: FlowRoutes;
  kind: TaskKind;
  hasResolve: boolean;
  checksBound: number;
  decideBound: number;
  nogit: boolean;
}

export type Resume =
  | { kind: "past-step"; index: number }
  | { kind: "retry-step"; step: string }
  | { kind: "checks"; pending: Pending }
  | { kind: "merge" };

export interface Pending {
  nextIndex: number;
  mergeAfter: boolean;
  emptyFix?: { step: string; round: number };
}

export interface Outcome {
  step: string;
  outcome: string;
  [fact: string]: unknown;
  round?: number;
  tree?: string;
  commit?: string;
  base?: string;
  headTree?: string;
  changeRequests?: boolean;
  summary?: string;
  hasSummary?: boolean;
  replies?: number;
  hasFindings?: boolean;
  qaVerdict?: "accept" | "changes";
  qaFindings?: number;
  verdict?: ReviewVerdict;
  outcomePresent?: boolean;
  outcomeStatus?: "done" | "upscope" | "blocked" | "failed";
  upscope?: boolean;
  stopKind?: string;
  causeKind?: string;
  details?: string;
  refusalDetails?: string;
  outside?: string[];
  names?: string[];
  lines?: string[];
  allInfra?: boolean;
  parkKind?: string;
  failure?: string;
  detail?: string;
  recoverySealed?: boolean;
  crashClass?: boolean;
  overflow?: boolean;
  stopCause?: string;
  event?: string;
  signalKind?: string;
  resumeData?: Resume;
  /** Facts filled by the engine for rules. */
  priorTree?: string;
  carried?: boolean | null;
  deferred?: { step: string; round: number };
}

export interface TaskState {
  at: string;
  round: number;
  /** Bounded-route budget counters. */
  used: Record<string, number>;
  /** Acceptance calls each flow step ran. */
  calls: Record<string, number>;
  /** Change-request launches per step (the acceptance bound reads these). */
  crqs: Record<string, number>;
  /** Extra acceptance calls bought by a decider's `changes`. */
  grants: Record<string, number>;
  decideCalls: number;
  signal?: { kind: string };
  resume?: Resume;
  saved?: { signal: { kind: string }; resume?: Resume };
  pending?: Pending;
  park?: { kind: string };
  verdict?: ReviewVerdict;
  terminal?: boolean;
  gateFix: boolean;
  gateFixCount: number;
  gatesFailures: number;
  gate: { red?: string[]; failure?: string };
  mergeFix: boolean;
  changes: boolean;
  clean: { revision: boolean; revised: boolean; red: string[]; accepted: string[] };
  resolveRan: boolean;
  emptyFix: { streak: number; tree?: string; gate?: string[]; failure?: string };
  lastChecksTree?: string;
  countedTree?: string;
  carry?: { tree: string; headTree: string } | null;
  seenTurn: boolean;
  crash: { step?: string; count: number; agentStep?: string };
}

const DEFAULT_BOUND = 2;
const FLOW_EVENTS = new Set([
  "TURN_DONE",
  "TURN_BLOCKED",
  "TURN_FAILED",
  "TURN_REFUSED",
  "TURN_CONTAINMENT",
]);
const COUNTED_EVENTS = new Set([
  ...FLOW_EVENTS,
  "DECIDE_TURN",
  "RESOLVE_TURN",
]);
const AGENT_EVENTS = new Set([
  ...COUNTED_EVENTS,
  "TURN_TRUNCATED",
  "TURN_CANCELLED",
  "TURN_INFRA",
]);

export function initial(flow: Flow): TaskState {
  return {
    at: flow.steps[0]?.id ?? "done",
    round: 1,
    used: {},
    calls: {},
    crqs: {},
    grants: {},
    decideCalls: 0,
    gateFix: false,
    gateFixCount: 0,
    gatesFailures: 0,
    gate: {},
    mergeFix: false,
    changes: false,
    clean: { revision: false, revised: false, red: [], accepted: [] },
    resolveRan: false,
    emptyFix: { streak: 0 },
    seenTurn: false,
    crash: { count: 0 },
  };
}

export function fold(flow: Flow, outcomes: Outcome[]): TaskState {
  let s = initial(flow);
  for (const o of outcomes) s = apply(flow, s, o);
  return s;
}

export function apply(flow: Flow, s: TaskState, o: Outcome): TaskState {
  prelude(flow, s, o);
  take(flow, s, o, lookup(flow, o));
  if (o.changeRequests === true && o.step) {
    s.crqs[o.step] = (s.crqs[o.step] ?? 0) + 1;
  }
  afterRecord(flow, s);
  return s;
}

/** Post-record bounds, also called for records that produce no route (commit/noop). */
export function advanceAfter(flow: Flow, s: TaskState): TaskState {
  afterRecord(flow, s);
  return s;
}

function prelude(flow: Flow, s: TaskState, o: Outcome): void {
  if (o.event && AGENT_EVENTS.has(o.event)) {
    if (o.event !== "TURN_INFRA") {
      s.crash.step = undefined;
      s.crash.count = 0;
      s.crash.agentStep = undefined;
    }
    if (COUNTED_EVENTS.has(o.event)) {
      const priorTree = s.countedTree;
      if (o.tree !== undefined) s.countedTree = o.tree;
      let carried: boolean | null = null;
      if (!s.seenTurn) {
        if (s.carry && priorTree === s.carry.tree)
          carried = s.carry.tree !== s.carry.headTree;
        s.seenTurn = true;
        s.carry = null;
      }
      o.priorTree = priorTree;
      o.carried = carried;
    }
  }
  if (o.event && FLOW_EVENTS.has(o.event) && stepIndex(flow, o.step) >= 0) {
    s.resolveRan = false;
    s.round = Math.max(s.round, o.round ?? s.round);
    s.calls[o.step] = (s.calls[o.step] ?? 0) + 1;
    if (
      s.saved &&
      o.step === flow.steps[0]?.id &&
      o.outcome !== "blocked" &&
      o.outcome !== "failed" &&
      o.outcome !== "refused"
    ) {
      s.signal = s.saved.signal;
      s.resume = s.saved.resume;
      s.saved = undefined;
      s.gateFix = false;
      clearEmptyFix(s);
    }
  }
  if (o.event === "DECIDE_TURN") {
    s.decideCalls += 1;
    if (s.signal) s.round = Math.max(s.round, o.round ?? s.round);
  }
  if (o.step === "checks" && o.outcome === "green" && o.tree !== undefined) {
    s.lastChecksTree = o.tree;
  }
}

function lookup(flow: Flow, o: Outcome): Route {
  const r = flow.routes[`${o.step}.${o.outcome}`] ?? flow.routes[`*.${o.outcome}`];
  if (r === undefined)
    throw new Error(`flow has no route for ${o.step}.${o.outcome}`);
  return r as Route; // makeFlow resolves rule-owned keys
}

/** The current outcome's rule route (and its params), if its route is a rule. */
export function ruleParams(flow: Flow, o: Outcome): RuleRoute | undefined { const r = lookup(flow, o); return typeof r === "object" && "rule" in r ? r : undefined; }

function take(flow: Flow, s: TaskState, o: Outcome, route: Route): TaskState {
  if (typeof route === "object" && "rule" in route) {
    const fn = rules[route.rule];
    if (!fn) throw new Error(`flow route references unknown rule ${route.rule}`);
    return take(flow, s, o, fn(s, o, flow));
  }
  if (typeof route === "string") return go(flow, s, o, route);
  const budget = route.charge ?? o.step;
  const max = route.max ?? stepBound(flow, budget);
  const used = s.used[budget] ?? 0;
  if (used >= max) return go(flow, s, o, route.spent);
  s.used[budget] = used + 1;
  return go(flow, s, o, route.to);
}

/** Perform a transition to `target`; the exported wrapper around `go` for rules. */
export function transitionTarget(
  flow: Flow,
  s: TaskState,
  o: Outcome,
  target: Target,
): TaskState {
  return go(flow, s, o, target);
}

function go(flow: Flow, s: TaskState, o: Outcome, target: Target): TaskState {
  const id =
    target === "fixTarget" ? (flow.routes.fixTarget ?? flow.steps[0]!.id) : target;
  switch (id) {
    case "none":
      return s;
    case "next":
      return nextTarget(flow, s, o);
    case "resume": {
      const resume = s.resume;
      s.signal = undefined;
      s.resume = undefined;
      approveResume(flow, s, resume);
      return s;
    }
    case "decide":
      raiseSignal(
        s,
        o.signalKind ?? `${o.step}.${o.outcome}`,
        o.resumeData ?? { kind: "past-step", index: Math.max(0, stepIndex(flow, o.step)) },
      );
      return s;
    case "park":
    case "pm":
      park(s, o.parkKind ?? `${o.step}.${o.outcome}`);
      return s;
    case "done":
      s.at = "done";
      s.terminal = true;
      return s;
    case "finish":
      s.at = "finish";
      return s;
    default:
      if (id === "checks" || id === "merge" || id === "resolve") {
        s.at = id;
        return s;
      }
      if (stepIndex(flow, id) >= 0) {
        return rework(flow, s, "plain", { at: id, round: s.round + 1 });
      }
      throw new Error(`unknown target ${id}`);
  }
}

/** The `next` target: productive answer, QA advance, review advance, or checks drain. */
function nextTarget(flow: Flow, s: TaskState, o: Outcome): TaskState {
  if (o.step === "checks") {
    if (!s.pending) return s;
    return advancePendingChecks(flow, s, s.pending);
  }
  const idx = stepIndex(flow, o.step);
  if (idx < 0) return s;
  const step = flow.steps[idx]!;
  if (step.qa) {
    s.gateFix = false;
    clearEmptyFix(s);
    s.clean.revision = false;
    s.mergeFix = false;
    s.changes = false;
    const nextIndex = idx + 1;
    const next = flow.steps[nextIndex];
    const checksNext = !next || isAcceptance(next);
    const judged =
      checksNext && o.tree !== undefined && o.tree === s.lastChecksTree;
    s.pending = checksNext && !judged ? { nextIndex, mergeAfter: false } : undefined;
    s.at = checksNext && !judged ? "checks" : phaseAfter(flow, nextIndex);
    return s;
  }
  if (step.review || step.adjudicate !== undefined) {
    s.gateFix = false;
    clearEmptyFix(s);
    s.clean.revision = false;
    s.mergeFix = false;
    s.changes = false;
    if (o.verdict !== undefined) s.verdict = o.verdict;
    s.pending = undefined;
    s.at = phaseAfter(flow, idx + 1);
    return s;
  }
  // Productive answer.
  s.changes = false;
  const nextIndex = idx + 1;
  const next = flow.steps[nextIndex];
  if (!next || isAcceptance(next)) {
    s.pending = {
      nextIndex,
      mergeAfter: s.mergeFix,
      ...(o.deferred ? { emptyFix: o.deferred } : {}),
    };
    s.at = "checks";
  } else {
    s.pending = undefined;
    s.at = next.id;
  }
  return s;
}

export type ReworkMode =
  | "plain"
  | "changes"
  | "gate"
  | "clean"
  | "mergeGate"
  | "sync"
  | "reminder"
  | "decideGate";

export interface ReworkOptions {
  at?: string;
  round?: number;
  verdict?: ReviewVerdict;
  grant?: string;
  mergeFix?: boolean;
  pending?: Pending;
  emptyFix?: TaskState["emptyFix"];
}

/**
 * The ONE rewind: every path back to the flow's first (fix) step lands here.
 * Each mode mirrors the flag resets its reducer transition owns.
 */
export function rework(
  flow: Flow,
  s: TaskState,
  mode: ReworkMode,
  opts: ReworkOptions = {},
): TaskState {
  switch (mode) {
    case "changes":
      s.gateFix = false;
      clearEmptyFix(s);
      s.clean.revision = false;
      s.mergeFix = false;
      s.changes = true;
      s.pending = undefined;
      if (opts.verdict !== undefined) s.verdict = opts.verdict;
      if (opts.grant) s.grants[opts.grant] = (s.grants[opts.grant] ?? 0) + 1;
      break;
    case "gate":
      s.clean.revision = false;
      s.gateFix = true;
      s.mergeFix = false;
      s.pending = undefined;
      break;
    case "clean":
      s.gateFix = false;
      clearEmptyFix(s);
      s.pending = undefined;
      break;
    case "mergeGate":
      s.gateFix = true;
      s.mergeFix = true;
      s.changes = false;
      s.pending = undefined;
      break;
    case "sync":
      s.gateFix = true;
      clearEmptyFix(s);
      s.mergeFix = false;
      s.changes = false;
      s.pending = undefined;
      break;
    case "reminder":
      s.emptyFix = opts.emptyFix ?? s.emptyFix;
      if (opts.pending !== undefined) s.pending = opts.pending;
      break;
    case "decideGate":
      s.gateFixCount = 1;
      clearEmptyFix(s);
      s.gateFix = true;
      s.mergeFix = opts.mergeFix === true;
      s.changes = false;
      s.clean.revision = false;
      s.pending = undefined;
      break;
    case "plain":
      s.pending = undefined;
      break;
  }
  if (opts.round !== undefined) s.round = opts.round;
  const at =
    opts.at === "fixTarget"
      ? (flow.routes.fixTarget ?? flow.steps[0]?.id ?? "done")
      : opts.at;
  s.at = at ?? flow.routes.fixTarget ?? flow.steps[0]?.id ?? "done";
  return s;
}

export function raiseSignal(s: TaskState, kind: string, resume: Resume): void {
  s.signal = { kind };
  s.resume = resume;
  s.at = "decide";
}

export function park(s: TaskState, kind: string): void {
  s.park = { kind };
  s.at = "parked";
  s.signal = undefined;
  s.resume = undefined;
}

export function approveResume(
  flow: Flow,
  s: TaskState,
  resume: Resume | undefined,
): void {
  if (resume?.kind === "checks") {
    advancePendingChecks(flow, s, resume.pending);
    return;
  }
  if (resume?.kind === "retry-step") {
    s.at = resume.step;
    if (resume.step !== "checks") s.pending = undefined;
    return;
  }
  if (resume?.kind === "merge") {
    s.gateFix = false;
    s.mergeFix = false;
    s.changes = false;
    s.pending = undefined;
    s.at = "merge";
    return;
  }
  const index = resume?.kind === "past-step" ? resume.index : -1;
  s.changes = false;
  const nextIndex = index + 1;
  const next = flow.steps[nextIndex];
  if (!next || isAcceptance(next)) {
    s.pending = { nextIndex, mergeAfter: s.mergeFix };
    s.at = "checks";
  } else {
    s.pending = undefined;
    s.at = next.id;
  }
}

export function advancePendingChecks(
  flow: Flow,
  s: TaskState,
  pending: Pending,
): TaskState {
  s.clean.revision = false;
  s.gateFix = false;
  clearEmptyFix(s);
  s.pending = undefined;
  s.at = pending.mergeAfter ? endPhase(flow) : phaseAfter(flow, pending.nextIndex);
  return s;
}

export function clearEmptyFix(s: TaskState): void {
  s.emptyFix = { streak: 0 };
}

export function fixTarget(flow: Flow): string {
  return flow.routes.fixTarget ?? flow.steps[0]?.id ?? "done";
}

export function endPhase(flow: Flow): string {
  return flow.kind === "spike" ? "finish" : "merge";
}

export function phaseAfter(flow: Flow, index: number): string {
  let at = index;
  while (at < flow.steps.length && flow.steps[at]!.adjudicate !== undefined)
    at += 1;
  if (at >= flow.steps.length) return endPhase(flow);
  return flow.steps[at]!.id;
}

export function stepIndex(flow: Flow, stepId: string): number {
  return flow.steps.findIndex((s) => s.id === stepId);
}

export function stepBound(flow: Flow, stepId: string): number {
  return flow.steps.find((s) => s.id === stepId)?.changeRequests ?? DEFAULT_BOUND;
}

export function isAcceptance(step: FlowStep | undefined): boolean {
  return step?.qa === true || step?.review === true || step?.adjudicate !== undefined;
}

export function checksFixLimit(flow: Flow): number {
  return flow.checksBound + 1;
}

export function decideLimit(flow: Flow): number {
  return flow.decideBound + 1;
}

function afterRecord(flow: Flow, s: TaskState): void {
  if (!s.terminal && !s.park && !s.signal) {
    const idx = stepIndex(flow, s.at);
    if (idx >= 0) {
      const step = flow.steps[idx]!;
      if (isAcceptance(step) && s.verdict !== "changes") {
        const limit =
          stepBound(flow, step.id) + 1 + (s.grants[step.id] ?? 0);
        if ((s.calls[step.id] ?? 0) >= limit) {
          raiseSignal(s, "change-requests-exhausted", {
            kind: "past-step",
            index: idx,
          });
        }
      }
    }
  }
  if (s.signal) {
    const route = flow.routes["decide.spent"];
    if (route !== undefined) {
      take(flow, s, { step: "decide", outcome: "spent" }, route);
    }
  }
}
