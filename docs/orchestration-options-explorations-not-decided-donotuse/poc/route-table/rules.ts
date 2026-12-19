/**
 * Named rules for behavior that is not a plain route. Each rule keeps the
 * reducer's transition (and its flag resets) for one outcome cluster.
 * Rule-owned routes may supply `to`, and bounded rules `max`/`spent`; rules
 * read those parameters here so configuration cannot bypass bookkeeping.
 */
import {
  advancePendingChecks,
  approveResume,
  checksFixLimit,
  clearEmptyFix,
  decideLimit,
  park,
  raiseSignal,
  rework,
  ruleParams,
  stepBound,
  stepIndex,
  transitionTarget,
  type Flow,
  type Outcome,
  type Resume,
  type Route,
  type Target,
  type TaskState,
} from "./engine.js";

type Rule = (s: TaskState, o: Outcome, f: Flow) => Route;

interface RuleParams {
  to?: Target;
  max?: number;
  spent?: Target;
}

function params(f: Flow, o: Outcome): RuleParams {
  return ruleParams(f, o) ?? {};
}

function applySpent(
  s: TaskState,
  o: Outcome,
  f: Flow,
  spent: Target | undefined,
  natural: {
    target: "decide" | "park";
    kind: string;
    parkKind?: string;
    resume?: Resume;
  },
): void {
  const target = spent ?? natural.target;
  if (target === "decide") {
    raiseSignal(
      s,
      natural.kind,
      natural.resume ?? {
        kind: "past-step",
        index: Math.max(0, stepIndex(f, o.step)),
      },
    );
    return;
  }
  if (target === "park") {
    park(s, natural.parkKind ?? natural.kind);
    return;
  }
  transitionTarget(f, s, o, target);
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function sameEmptyFix(s: TaskState, o: Outcome): boolean {
  if (s.emptyFix.tree !== o.tree) return false;
  const cur = s.gate.red ?? [];
  const prev = s.emptyFix.gate ?? [];
  if (!sameSet(cur, prev)) return false;
  return (s.emptyFix.failure ?? "") === (s.gate.failure ?? "");
}

function raiseRedChecksSignal(
  s: TaskState,
  o: Outcome,
  pending: NonNullable<TaskState["pending"]>,
): void {
  raiseSignal(s, "gates", { kind: "checks", pending });
  s.gateFix = false;
  s.gate = { red: o.names ?? [], failure: o.failure };
  s.mergeFix = false;
  s.pending = undefined;
}

function settleCleanlinessRevision(
  s: TaskState,
  o: Outcome,
  f: Flow,
  p: RuleParams,
): void {
  s.clean.revision = true;
  s.clean.revised = true;
  s.clean.red = o.lines ?? [];
  s.gateFix = false;
  clearEmptyFix(s);
  s.gate = { red: o.names ?? [], failure: o.failure };
  rework(f, s, "clean", { at: p.to });
}

function gateFixLoop(
  s: TaskState,
  o: Outcome,
  f: Flow,
  pending: NonNullable<TaskState["pending"]>,
  p: RuleParams,
): void {
  const max = p.max ?? checksFixLimit(f);
  s.gateFixCount += 1;
  if (s.gateFixCount > max) {
    s.gateFix = false;
    s.gate = { red: o.names ?? [], failure: o.failure };
    s.mergeFix = false;
    s.pending = undefined;
    applySpent(s, o, f, p.spent, {
      target: "decide",
      kind: "gates",
      parkKind: "gates",
      resume: { kind: "checks", pending },
    });
    return;
  }
  s.gateFix = true;
  s.gate = { red: o.names ?? [], failure: o.failure };
  rework(f, s, "gate", { at: p.to });
}

function deferredSignal(
  s: TaskState,
  o: Outcome,
  f: Flow,
  pending: NonNullable<TaskState["pending"]>,
): boolean {
  const deferred = pending.emptyFix;
  if (!deferred) return false;
  if (s.gate.red !== undefined && !sameSet(o.names ?? [], s.gate.red)) return false;
  clearEmptyFix(s);
  s.pending = undefined;
  raiseSignal(s, "empty-diff", {
    kind: "past-step",
    index: Math.max(0, stepIndex(f, deferred.step)),
  });
  return true;
}

const productiveDone: Rule = (s, o, f) => {
  const idx = stepIndex(f, o.step);
  const p = params(f, o);
  const committed =
    o.outcomeStatus === "done" &&
    o.tree !== undefined &&
    f.kind !== "spike" &&
    !f.nogit &&
    (o.priorTree !== undefined
      ? o.tree === o.priorTree
      : o.commit !== undefined && o.commit === o.base);
  const replies = o.replies ?? 0;
  const none =
    o.upscope === true ||
    !committed ||
    o.carried === true ||
    (s.changes && replies > 0);
  if (!none) {
    if (o.carried !== false && s.gateFix) {
      if (o.tree !== undefined && o.tree === s.lastChecksTree) {
        // already-green tree: an ordinary answer
      } else if (s.emptyFix.streak > 0 && sameEmptyFix(s, o)) {
        clearEmptyFix(s);
        s.pending = undefined;
        raiseSignal(s, "empty-diff", { kind: "past-step", index: Math.max(0, idx) });
        return "none";
      } else {
        s.emptyFix = {
          streak: 1,
          tree: o.tree,
          gate: s.gate.red ? [...s.gate.red] : [],
          failure: s.gate.failure,
        };
        s.pending = {
          nextIndex: idx + 1,
          mergeAfter: s.mergeFix,
          emptyFix: { step: o.step, round: o.round ?? s.round },
        };
        rework(f, s, "reminder", { at: p.to });
        return "none";
      }
      clearEmptyFix(s);
    } else if (o.carried !== false && s.clean.revision) {
      o.deferred = { step: o.step, round: o.round ?? s.round };
    } else {
      clearEmptyFix(s);
      s.pending = undefined;
      raiseSignal(s, "empty-diff", { kind: "past-step", index: Math.max(0, idx) });
      return "none";
    }
  } else {
    clearEmptyFix(s);
  }
  if (s.clean.revision && (replies > 0 || o.hasSummary === true)) {
    s.clean.accepted = [...s.clean.red];
  }
  return "next";
};

const checksRed: Rule = (s, o, f) => {
  const pending = s.pending;
  if (!pending) return "none";
  const p = params(f, o);
  s.clean.revision = false;
  if (deferredSignal(s, o, f, pending)) return "none";
  clearEmptyFix(s);
  if (s.gateFixCount === 0 && !s.gateFix) {
    raiseRedChecksSignal(s, o, pending);
    return "none";
  }
  gateFixLoop(s, o, f, pending, p);
  return "none";
};

const checksCleanliness: Rule = (s, o, f) => {
  const pending = s.pending;
  if (!pending) return "none";
  const p = params(f, o);
  const lines = o.lines ?? [];
  const accepted =
    lines.length > 0 && lines.every((line) => s.clean.accepted.includes(line));
  if (accepted) {
    advancePendingChecks(f, s, pending);
    return "none";
  }
  if (!s.clean.revised) {
    settleCleanlinessRevision(s, o, f, p);
    return "none";
  }
  s.clean.revision = false;
  if (deferredSignal(s, o, f, pending)) return "none";
  clearEmptyFix(s);
  gateFixLoop(s, o, f, pending, p);
  return "none";
};

const checksCrash: Rule = (s, o) => {
  if (!s.pending || o.recoverySealed === true) return "none";
  if (crashStrike(s, "checks")) onCrashRepeat(s, "checks");
  return "none";
};

const qaChanges: Rule = (s, o, f) => {
  const idx = stepIndex(f, o.step);
  const p = params(f, o);
  const max = p.max ?? stepBound(f, o.step);
  const prior = s.crqs[o.step] ?? 0;
  if (prior >= max) {
    s.changes = false;
    s.pending = undefined;
    applySpent(s, o, f, p.spent, {
      target: "decide",
      kind: "invalid-outcome",
      parkKind: "invalid-outcome",
      resume: { kind: "past-step", index: idx },
    });
    return "none";
  }
  if ((o.qaFindings ?? 0) === 0) {
    s.changes = false;
    s.pending = undefined;
    park(s, "invalid-outcome");
    return "none";
  }
  rework(f, s, "changes", {
    round: (o.round ?? s.round) + 1,
    verdict: "changes",
    at: p.to,
  });
  return "none";
};

const reviewChanges: Rule = (s, o, f) => {
  const idx = stepIndex(f, o.step);
  const p = params(f, o);
  const max = p.max ?? stepBound(f, o.step);
  s.verdict = "changes";
  if ((s.crqs[o.step] ?? 0) >= max) {
    s.changes = false;
    s.pending = undefined;
    applySpent(s, o, f, p.spent, {
      target: "decide",
      kind: "invalid-outcome",
      parkKind: "invalid-outcome",
      resume: { kind: "past-step", index: idx },
    });
    return "none";
  }
  rework(f, s, "changes", {
    round: (o.round ?? s.round) + 1,
    verdict: "changes",
    at: p.to,
  });
  return "none";
};

const reviewReject: Rule = (s, o, f) => {
  const idx = stepIndex(f, o.step);
  const p = params(f, o);
  const max = p.max ?? stepBound(f, o.step);
  s.verdict = "reject";
  if ((s.crqs[o.step] ?? 0) >= max) {
    applySpent(s, o, f, p.spent, {
      target: "park",
      kind: "change-requests-exhausted",
      resume: { kind: "past-step", index: idx },
    });
    return "none";
  }
  rework(f, s, "changes", {
    round: (o.round ?? s.round) + 1,
    verdict: "changes",
    at: p.to,
  });
  return "none";
};

const reviewMissing: Rule = (s) => {
  s.verdict = undefined;
  return "none";
};

const mergeRed: Rule = (s, o, f) => {
  const p = params(f, o);
  const max = p.max ?? checksFixLimit(f);
  s.gateFixCount += 1;
  s.gatesFailures += 1;
  clearEmptyFix(s);
  s.gate = { red: o.names ?? [], failure: o.failure ?? o.detail };
  if (s.gatesFailures === 1 && s.gateFixCount <= max) {
    rework(f, s, "mergeGate", { at: p.to });
    return "none";
  }
  s.gateFix = false;
  s.mergeFix = false;
  s.pending = undefined;
  applySpent(s, o, f, p.spent, {
    target: "decide",
    kind: "gates",
    parkKind: "gates",
    resume: { kind: "merge" },
  });
  return "none";
};

const mergeConflict: Rule = (s, o, f) => {
  const p = params(f, o);
  if (s.resolveRan || !f.hasResolve || p.max === 0) {
    applySpent(s, o, f, p.spent, {
      target: "decide",
      kind: "conflict",
      parkKind: "conflict",
      resume: { kind: "merge" },
    });
    return "none";
  }
  s.gateFix = false;
  s.mergeFix = false;
  s.changes = false;
  s.pending = undefined;
  transitionTarget(f, s, o, p.to ?? "resolve");
  return "none";
};

const resolveDone: Rule = (s, o, f) => {
  s.resolveRan = true;
  const outside = o.outside ?? [];
  if (outside.length > 0) {
    const acc = f.steps.findIndex(
      (step) => step.qa === true || step.review === true,
    );
    if (acc < 0) {
      park(s, "stuck");
      return "none";
    }
    s.round = Math.max(s.round, (o.round ?? s.round) + 1);
    s.pending = undefined;
    s.at = f.steps[acc]!.id;
  } else {
    s.pending = { nextIndex: f.steps.length, mergeAfter: true };
    s.at = "checks";
  }
  s.gateFix = false;
  s.mergeFix = false;
  s.changes = false;
  clearEmptyFix(s);
  return "none";
};

function crashStrike(s: TaskState, step: string): boolean {
  if (s.crash.step === step) s.crash.count += 1;
  else {
    s.crash.step = step;
    s.crash.count = 1;
  }
  return s.crash.count >= 2;
}

function onCrashRepeat(s: TaskState, step: string): void {
  if (step === "decide") {
    park(s, s.signal?.kind ?? "infra");
    return;
  }
  raiseSignal(s, "infra", { kind: "retry-step", step });
}

const crash: Rule = (s, o) => {
  if (o.event === "SCRIPT_CRASH") {
    if (s.crash.agentStep === o.step) {
      s.crash.agentStep = undefined;
      return "none";
    }
    if (crashStrike(s, o.step)) onCrashRepeat(s, o.step);
    return "none";
  }
  if (crashStrike(s, o.step)) onCrashRepeat(s, o.step);
  s.crash.agentStep = o.step;
  return "none";
};

const overflow: Rule = (s, o) => {
  if (o.step === "decide") {
    park(s, s.signal?.kind ?? "overflow");
    return "none";
  }
  raiseSignal(s, "overflow", { kind: "retry-step", step: o.step });
  return "none";
};

const containment: Rule = (s, o, f) => {
  raiseSignal(s, "containment", {
    kind: "past-step",
    index: Math.max(0, stepIndex(f, o.step)),
  });
  return "none";
};

const syncConflict: Rule = (s, o, f) => {
  if (s.terminal || s.park) return "none";
  const p = params(f, o);
  if (s.signal?.kind === "conflict") {
    s.signal = undefined;
    s.resume = undefined;
  } else if (s.signal && s.saved === undefined) {
    s.saved = { signal: s.signal, resume: s.resume };
    s.signal = undefined;
    s.resume = undefined;
  }
  s.gate = { failure: o.detail };
  rework(f, s, "sync", { at: p.to });
  return "none";
};

const baseAdvance: Rule = (s, o) => {
  s.countedTree = o.tree ?? s.countedTree;
  if (!s.seenTurn && o.tree !== undefined && o.headTree !== undefined) {
    s.carry = { tree: o.tree, headTree: o.headTree };
  }
  return "none";
};

const decideApprove: Rule = (s, o, f) => {
  const resume = s.resume;
  if (!s.signal) {
    s.resume = undefined;
    return "none";
  }
  s.signal = undefined;
  s.resume = undefined;
  approveResume(f, s, resume);
  return "none";
};

const decideChanges: Rule = (s, o, f) => {
  const signal = s.signal;
  const resume = s.resume;
  if (!signal) {
    s.resume = undefined;
    return "none";
  }
  s.signal = undefined;
  s.resume = undefined;
  const p = params(f, o);
  const max = p.max ?? f.decideBound;
  const prior = s.decideCalls - 1;
  if (prior >= max) {
    applySpent(s, o, f, p.spent, {
      target: "park",
      kind: "invalid-outcome",
      resume: resume ?? {
        kind: "past-step",
        index: Math.max(0, stepIndex(f, o.step)),
      },
    });
    return "none";
  }
  if (signal.kind === "gates") {
    rework(f, s, "decideGate", {
      mergeFix: resume?.kind === "merge",
      at: p.to,
    });
    return "none";
  }
  const granted =
    resume?.kind === "past-step" ? f.steps[resume.index]?.id : undefined;
  rework(f, s, "changes", {
    round: (o.round ?? s.round) + 1,
    verdict: "changes",
    grant: granted,
    at: p.to,
  });
  return "none";
};

const decideReject: Rule = (s) => {
  const signal = s.signal;
  if (!signal) {
    s.resume = undefined;
    return "none";
  }
  s.signal = undefined;
  s.resume = undefined;
  park(s, signal.kind);
  return "none";
};

const decideNoOutput: Rule = (s) => {
  const signal = s.signal;
  if (!signal) {
    s.resume = undefined;
    return "none";
  }
  s.signal = undefined;
  s.resume = undefined;
  park(s, signal.kind);
  return "none";
};

const decideInvalid: Rule = (s) => {
  if (!s.signal) {
    s.resume = undefined;
    return "none";
  }
  s.signal = undefined;
  s.resume = undefined;
  park(s, "invalid-outcome");
  return "none";
};

const decideSpent: Rule = (s, o, f) => {
  if (!s.signal || s.park || s.terminal) return "none";
  const p = params(f, o);
  const max = p.max ?? decideLimit(f);
  if (s.decideCalls < max) return "none";
  const kind = s.signal.kind;
  s.signal = undefined;
  s.resume = undefined;
  applySpent(s, o, f, p.spent ?? p.to, { target: "park", kind });
  return "none";
};

const terminal: Rule = (s) => {
  s.terminal = true;
  s.at = "done";
  return "none";
};

const noop: Rule = () => "none";

export const rules: Record<string, Rule> = {
  productiveDone,
  checksRed,
  checksCleanliness,
  checksCrash,
  qaChanges,
  reviewChanges,
  reviewReject,
  reviewMissing,
  mergeRed,
  mergeConflict,
  resolveDone,
  crash,
  overflow,
  containment,
  syncConflict,
  baseAdvance,
  decideApprove,
  decideChanges,
  decideReject,
  decideNoOutput,
  decideInvalid,
  decideSpent,
  terminal,
  noop,
};
