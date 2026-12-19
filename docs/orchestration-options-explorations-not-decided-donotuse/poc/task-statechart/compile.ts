/**
 * compileTaskFlow: one XState v5 statechart per FlowDefinition.
 *
 * The machine is a pure reducer over record events: every action is an
 * `assign` and the machine runs no effects. Each configured agent step is the
 * reusable compound sub-machine `sync -> turn -> validate -> commit`; kernel
 * steps are explicit states (`checks`, `merge`, `resolve`, `finish`, `decide`)
 * and `parked`/`done` are final. Counters live in context, bounds are guards,
 * and mechanical signals interrupt from the `active` parent with the resume
 * point recorded in context.
 */
import { assign, raise, setup } from "xstate";
import type {
  FlowDefinition,
  ReviewVerdict,
  TaskKind,
} from "../../../../plugins/software-factory/src/kernel/types.js";
import type { TaskEvent } from "./classify.js";
import {
  buildFlowMeta,
  endPhase as endPhaseOf,
  phaseAfterIndex,
  type FlowMeta,
  type FlowRoutes,
  type FlowStepMeta,
  type PendingChecksLite,
  type StepKind,
  type TaskFlow,
} from "./model.js";

export type {
  FlowMeta,
  FlowRoutes,
  FlowStepMeta,
  PendingChecksLite,
  StepKind,
  TaskFlow,
} from "./model.js";

export type SignalResumeLite =
  | { kind: "past-step"; index: number }
  | { kind: "retry-step"; step: string }
  | { kind: "checks"; pending: PendingChecksLite }
  | { kind: "merge" };

export interface SignalLite {
  kind: string;
  evidence: string;
}

export type PendingTurn = Extract<TaskEvent, { type: "TURN_DONE" }>;

export interface TaskContext {
  // flow metadata compiled from the FlowDefinition
  steps: FlowStepMeta[];
  kind: TaskKind;
  endPhase: "merge" | "finish";
  hasResolve: boolean;
  firstStep: string;
  fixTarget: string;
  checksBound: number;
  checksLimit: number;
  decideBound: number;
  decideLimit: number;
  routes: FlowRoutes;
  // required counters
  calls: Record<string, number>;
  changeRequests: Record<string, number>;
  grants: Record<string, number>;
  gateFixCount: number;
  gatesFailures: number;
  decideCalls: number;
  round: number;
  // reducer state
  phase: string;
  stepIndex: number;
  verdict?: ReviewVerdict;
  commit?: string;
  park: SignalLite | null;
  pendingSignal: SignalLite | null;
  signalResume: SignalResumeLite | null;
  syncSignal: { signal: SignalLite; resume: SignalResumeLite | null } | null;
  gateFix: boolean;
  gateLastCall: boolean;
  gateFailure?: string;
  gateRed?: string[];
  emptyFixStreak: number;
  cleanlinessRevision: boolean;
  cleanlinessRevised: boolean;
  cleanlinessJustified: boolean;
  cleanlinessRedLines: string[];
  cleanlinessAccepted: string[];
  mergeFix: boolean;
  changesPending: boolean;
  fixSource?: { round: number; step: string };
  pendingChecks: PendingChecksLite | null;
  lastChecksTree?: string;
  lastTree?: string;
  countedTree?: string;
  creationAdvance: { tree: string; headTree: string } | null;
  seenCountedTurn: boolean;
  resolveRan: boolean;
  validateHasFindings: boolean;
  lastInfraStep?: string;
  infraRepeatCount: number;
  lastAgentCrashStep?: string;
  // transient substate work
  pendingTurn?: PendingTurn;
  dueTarget?: string;
}

const DEFAULT_BOUND = 2;

function initialContext(
  meta: FlowMeta,
  kind: TaskKind,
  routes: FlowRoutes,
): TaskContext {
  return {
    steps: meta.steps.map((s) => ({ ...s })),
    kind,
    endPhase: endPhaseOf(kind),
    hasResolve: meta.hasResolve,
    firstStep: meta.firstStep,
    fixTarget: routes.fixTarget ?? meta.firstStep,
    checksBound: meta.checksBound,
    checksLimit: meta.checksLimit,
    decideBound: meta.decideBound,
    decideLimit: meta.decideLimit,
    routes,
    calls: {},
    changeRequests: {},
    grants: {},
    gateFixCount: 0,
    gatesFailures: 0,
    decideCalls: 0,
    round: 1,
    phase: meta.firstStep,
    stepIndex: 0,
    park: null,
    pendingSignal: null,
    signalResume: null,
    syncSignal: null,
    gateFix: false,
    gateLastCall: false,
    emptyFixStreak: 0,
    cleanlinessRevision: false,
    cleanlinessRevised: false,
    cleanlinessJustified: false,
    cleanlinessRedLines: [],
    cleanlinessAccepted: [],
    mergeFix: false,
    changesPending: false,
    pendingChecks: null,
    creationAdvance: null,
    seenCountedTurn: false,
    resolveRan: false,
    validateHasFindings: false,
    infraRepeatCount: 0,
  };
}

// ---------------------------------------------------------------------------
// Pure helpers shared by guards and actions
// ---------------------------------------------------------------------------

function phaseAfterCtx(ctx: TaskContext, index: number): string {
  let at = index;
  while (at < ctx.steps.length && ctx.steps[at]!.kind === "adjudicate")
    at += 1;
  if (at >= ctx.steps.length) return ctx.endPhase;
  return ctx.steps[at]!.id;
}

function drainPhaseCtx(ctx: TaskContext, pending: PendingChecksLite): string {
  return pending.mergeAfter
    ? ctx.endPhase
    : phaseAfterCtx(ctx, pending.nextIndex);
}

function stepIndexIn(ctx: TaskContext, stepId: string): number {
  return ctx.steps.findIndex((s) => s.id === stepId);
}

function stepMetaOfCtx(
  ctx: TaskContext,
  stepId: string,
): FlowStepMeta | undefined {
  return ctx.steps.find((s) => s.id === stepId);
}

function stepBoundOf(ctx: TaskContext, stepId: string): number {
  return stepMetaOfCtx(ctx, stepId)?.bound ?? DEFAULT_BOUND;
}

function lastCallFor(ctx: TaskContext, stepId: string): boolean {
  return (
    (ctx.changeRequests[stepId] ?? 0) >= stepBoundOf(ctx, stepId)
  );
}

function acceptanceBoundSpent(ctx: TaskContext, stepId: string): boolean {
  const meta = stepMetaOfCtx(ctx, stepId);
  if (!meta || !meta.isAcceptance) return false;
  if (ctx.pendingSignal || ctx.park) return false;
  if (ctx.verdict === "changes") return false;
  const limit = meta.reviewLimit + (ctx.grants[stepId] ?? 0);
  return (ctx.calls[stepId] ?? 0) >= limit;
}

function budgetEvidence(ctx: TaskContext, stepId: string): string {
  const meta = stepMetaOfCtx(ctx, stepId);
  const limit = (meta?.reviewLimit ?? 1) + (ctx.grants[stepId] ?? 0);
  return `after verdict "${ctx.verdict ?? "none"}" (${limit} call${limit === 1 ? "" : "s"})`;
}

function fixRoundTargetPhase(
  ctx: TaskContext,
  resume: SignalResumeLite | null,
): string {
  if (resume?.kind === "past-step") {
    const granted = ctx.steps[resume.index];
    if (granted) {
      const route = ctx.routes[`${granted.id}.changes`];
      if (route) return route;
    }
  }
  return ctx.fixTarget;
}

function approveTargetPhase(
  ctx: TaskContext,
  resume: SignalResumeLite | null,
): string {
  if (resume?.kind === "checks") return drainPhaseCtx(ctx, resume.pending);
  if (resume?.kind === "retry-step") return resume.step;
  if (resume?.kind === "merge") return "merge";
  const index = resume?.kind === "past-step" ? resume.index : ctx.stepIndex;
  const stepIndex = index + 1;
  const next = ctx.steps[stepIndex];
  if (!next || next.isAcceptance) return "checks";
  return next.id;
}

function nextCrashCount(ctx: TaskContext, step: string): number {
  return ctx.lastInfraStep === step ? ctx.infraRepeatCount + 1 : 1;
}

function withChangeRequest(
  ctx: TaskContext,
  event: TaskEvent,
): Partial<TaskContext> {
  if (!("step" in event)) return {};
  const flag =
    "changeRequests" in event &&
    (event as { changeRequests?: boolean }).changeRequests === true;
  if (!flag) return {};
  return {
    changeRequests: {
      ...ctx.changeRequests,
      [event.step]: (ctx.changeRequests[event.step] ?? 0) + 1,
    },
  };
}

function adjudicationDueAt(
  ctx: TaskContext,
  reviewStepId: string,
  adjudicator: FlowStepMeta,
): boolean {
  if (adjudicator.adjudicate === "all") return true;
  const bound = stepBoundOf(ctx, reviewStepId);
  const nextRound = (ctx.changeRequests[reviewStepId] ?? 0) + 1;
  return bound > 0 && nextRound >= bound;
}

function resetCrash(): Partial<TaskContext> {
  return {
    lastInfraStep: undefined,
    infraRepeatCount: 0,
    lastAgentCrashStep: undefined,
  };
}

function restoreSyncSignalFor(
  ctx: TaskContext,
  step: string,
): Partial<TaskContext> {
  if (!ctx.syncSignal || step !== ctx.firstStep) return {};
  return {
    pendingSignal: ctx.syncSignal.signal,
    signalResume: ctx.syncSignal.resume,
    syncSignal: null,
    gateFix: false,
    gateLastCall: false,
    emptyFixStreak: 0,
  };
}

// ---------------------------------------------------------------------------
// ONE shared setup(): types, guards, actions (the shared vocabulary)
// ---------------------------------------------------------------------------

const taskFlowKit = setup({
  types: {
    context: {} as TaskContext,
    events: {} as TaskEvent,
    input: {} as { kind?: TaskKind } | undefined,
  },
  guards: {
    // ---- signals / decide bound ----
    hasPendingSignal: ({ context }) => context.pendingSignal !== null,
    decideBudgetSpent: ({ context }) =>
      context.decideCalls >= context.decideLimit,
    hasPendingChecks: ({ context }) => context.pendingChecks !== null,
    acceptanceBudgetSpent: (
      { context },
      params: { stepId: string },
    ) => acceptanceBoundSpent(context, params.stepId),
    dueTargetBudgetSpent: ({ context }) => {
      if (!context.dueTarget) return false;
      return acceptanceBoundSpent(context, context.dueTarget);
    },

    // ---- checks ----
    evAllInfra: ({ event }) =>
      event.type === "CHECKS_RED" && event.allInfra === true,
    checksRedFirst: ({ context }) =>
      context.pendingChecks !== null &&
      context.gateFixCount === 0 &&
      !context.gateFix,
    checksRedExhausted: ({ context }) =>
      context.pendingChecks !== null &&
      context.gateFixCount + 1 > context.checksLimit,
    checksRedWithin: ({ context }) => context.pendingChecks !== null,
    pendingDrainsTo: ({ context }, params: { target: string }) => {
      if (!context.pendingChecks) return false;
      return drainPhaseCtx(context, context.pendingChecks) === params.target;
    },
    checksCrashSealed: ({ event }) =>
      event.type === "CHECKS_CRASH" && event.recoverySealed,
    checksCrashRepeatSecond: ({ context, event }) =>
      event.type === "CHECKS_CRASH" &&
      context.pendingChecks !== null &&
      nextCrashCount(context, "checks") >= 2,
    checksCrashHasPending: ({ context, event }) =>
      event.type === "CHECKS_CRASH" && context.pendingChecks !== null,
    cleanlinessAcceptedAll: ({ context, event }) =>
      event.type === "CHECKS_CLEANLINESS" &&
      event.lines.length > 0 &&
      event.lines.every((line) => context.cleanlinessAccepted.includes(line)),
    cleanlinessAcceptedDrainTo: (
      { context, event },
      params: { target: string },
    ) => {
      if (event.type !== "CHECKS_CLEANLINESS") return false;
      if (!context.pendingChecks) return false;
      const accepted =
        event.lines.length > 0 &&
        event.lines.every((line) =>
          context.cleanlinessAccepted.includes(line),
        );
      if (!accepted) return false;
      return drainPhaseCtx(context, context.pendingChecks) === params.target;
    },
    cleanlinessFirstRevision: ({ context }) => !context.cleanlinessRevised,

    // ---- merge / resolve ----
    mergeGatesWithin: ({ context }) =>
      context.gatesFailures === 0 &&
      context.gateFixCount + 1 <= context.checksLimit,
    resolveAvailable: ({ context }) =>
      context.hasResolve && !context.resolveRan,
    resolveHasOutside: ({ event }) =>
      (event.type === "RESOLVE_TURN" || event.type === "RESOLVE_SCRIPT") &&
      event.outside.length > 0,

    // ---- flow turn validation (context.pendingTurn) ----
    turnEventForStep: ({ event }, params: { stepId: string }) => event.type === "TURN_DONE" && event.step === params.stepId,
    turnQaAccept: ({ context }) =>
      context.pendingTurn?.qaVerdict === "accept",
    turnQaChanges: ({ context }) =>
      context.pendingTurn?.qaVerdict === "changes",
    turnQaChangesLastCall: (
      { context },
      params: { stepId: string },
    ) =>
      context.pendingTurn?.qaVerdict === "changes" &&
      lastCallFor(context, params.stepId),
    turnQaChangesEmptyFindings: ({ context }) =>
      context.pendingTurn?.qaVerdict === "changes" &&
      (context.pendingTurn.qaFindings.length ?? 0) === 0,
    turnVerdictApprove: ({ context }) =>
      context.pendingTurn?.verdict === "approve",
    turnVerdictChanges: ({ context }) =>
      context.pendingTurn?.verdict === "changes",
    turnVerdictChangesLastCall: (
      { context },
      params: { stepId: string },
    ) =>
      context.pendingTurn?.verdict === "changes" &&
      lastCallFor(context, params.stepId),
    turnVerdictReject: ({ context }) =>
      context.pendingTurn?.verdict === "reject",
    turnVerdictRejectLastCall: (
      { context },
      params: { stepId: string },
    ) =>
      context.pendingTurn?.verdict === "reject" &&
      lastCallFor(context, params.stepId),
    pendingNoValidOutcome: ({ context }, params: { kind: StepKind }) => {
      const turn = context.pendingTurn;
      if (!turn) return false;
      if (params.kind === "productive") return !turn.outcomePresent;
      if (params.kind === "qa")
        return turn.qaVerdict !== "accept" && turn.qaVerdict !== "changes";
      return (
        turn.verdict !== "approve" &&
        turn.verdict !== "changes" &&
        turn.verdict !== "reject"
      );
    },

    // ---- generic failure / crash handling ----
    infraOverflow: ({ event }) =>
      event.type === "TURN_INFRA" && event.overflow,
    infraRecoverySealed: ({ event }) =>
      event.type === "TURN_INFRA" && event.recoverySealed,
    infraFree: ({ event }) =>
      event.type === "TURN_INFRA" && !event.crashClass && !event.overflow,
    crashRepeatSecond: ({ context, event }) => {
      if (!("step" in event)) return false;
      return nextCrashCount(context, event.step) >= 2;
    },
    scriptCrashMirror: ({ context, event }) =>
      event.type === "SCRIPT_CRASH" &&
      context.lastAgentCrashStep === event.step,

    // ---- decide transitions ----
    noPendingSignal: ({ context }) => context.pendingSignal === null,
    decideRefused: ({ event }) =>
      event.type === "DECIDE_TURN" && event.refused,
    decideBlocked: ({ event }) =>
      event.type === "DECIDE_TURN" && event.outcomeStatus === "blocked",
    decideFailed: ({ event }) =>
      event.type === "DECIDE_TURN" && event.outcomeStatus === "failed",
    decideNoStatus: ({ event }) =>
      event.type === "DECIDE_TURN" && !event.outcomePresent,
    decideApprovesTo: (
      { context, event },
      params: { target: string },
    ) => {
      if (event.type !== "DECIDE_TURN" || event.verdict !== "approve")
        return false;
      if (!context.pendingSignal) return false;
      return approveTargetPhase(context, context.signalResume) === params.target;
    },
    decideChangesLastCall: ({ context, event }) =>
      event.type === "DECIDE_TURN" &&
      event.verdict === "changes" &&
      context.pendingSignal !== null &&
      context.decideCalls >= context.decideBound,
    decideChangesGatesMerge: ({ context, event }) =>
      event.type === "DECIDE_TURN" &&
      event.verdict === "changes" &&
      context.pendingSignal?.kind === "gates" &&
      context.signalResume?.kind === "merge",
    decideChangesGatesOther: ({ context, event }) =>
      event.type === "DECIDE_TURN" &&
      event.verdict === "changes" &&
      context.pendingSignal?.kind === "gates" &&
      context.signalResume?.kind !== "merge",
    decideFixRoundTo: (
      { context, event },
      params: { target: string },
    ) => {
      if (event.type !== "DECIDE_TURN" || event.verdict !== "changes")
        return false;
      if (!context.pendingSignal) return false;
      if (context.decideCalls >= context.decideBound) return false;
      if (context.pendingSignal.kind === "gates") return false;
      return (
        fixRoundTargetPhase(context, context.signalResume) === params.target
      );
    },
    decideReject: ({ event }) =>
      event.type === "DECIDE_TURN" && event.verdict === "reject",

    // ---- commit routing ----
    dueTargetIs: ({ context }, params: { target: string }) =>
      context.dueTarget === params.target,
  },
  actions: {
    noop: () => {},
    raiseSignalPending: raise({ type: "SIGNAL_PENDING" }),
    replayEvent: raise(({ event }) => event),

    // ---- generic record facts ----
    recordCommitTree: assign(({ context, event }) => {
      if (event.type !== "COMMIT_RECORD") return {};
      return event.tree !== undefined ? { lastTree: event.tree } : {};
    }),
    recordBaseAdvance: assign(({ context, event }) => {
      if (event.type !== "BASE_ADVANCE") return {};
      return {
        countedTree: event.tree ?? context.countedTree,
        creationAdvance:
          !context.seenCountedTurn &&
          event.tree !== undefined &&
          event.headTree !== undefined
            ? { tree: event.tree, headTree: event.headTree }
            : context.creationAdvance,
      };
    }),
    recordGreenTree: assign(({ context, event }) => {
      if (event.type !== "CHECKS_GREEN") return {};
      return event.tree !== undefined ? { lastChecksTree: event.tree } : {};
    }),
    recordAgentLaunchOnly: assign(({ context, event }) =>
      withChangeRequest(context, event),
    ),
    resetCrashTracking: assign(() => resetCrash()),
    incrementChangeRequest: assign(({ context, event }) =>
      withChangeRequest(context, event),
    ),

    // ---- signal parent ----
    parkFromSpentSignal: assign(({ context }) => {
      const signal = context.pendingSignal;
      if (!signal) return {};
      return {
        park: {
          kind: signal.kind,
          detail: `${signal.evidence}; the decider spent its ${context.decideLimit} calls`,
        },
        pendingSignal: null,
        signalResume: null,
        phase: "parked",
      };
    }),
    enterDecide: assign({ phase: "decide" }),

    // ---- sync conflict ----
    applySyncConflict: assign(
      ({ context, event }, params: { phase: string }) => {
        if (event.type !== "SYNC_CONFLICT") return {};
        const updates: Partial<TaskContext> = {
          gateFix: true,
          gateLastCall: false,
          emptyFixStreak: 0,
          gateFailure: event.detail,
          gateRed: undefined,
          mergeFix: false,
          changesPending: false,
          pendingChecks: null,
          stepIndex: 0,
          phase: params.phase,
        };
        if (context.pendingSignal?.kind === "conflict") {
          updates.pendingSignal = null;
          updates.signalResume = null;
        } else if (context.pendingSignal && context.syncSignal === null) {
          updates.syncSignal = {
            signal: context.pendingSignal,
            resume: context.signalResume,
          };
          updates.pendingSignal = null;
          updates.signalResume = null;
        }
        return updates;
      },
    ),

    // ---- flow turn: stage 1 (common bookkeeping + validate entry) ----
    prepareFlowTurn: assign(
      (
        { context, event },
        params: { verdictOwner: boolean; productive: boolean },
      ) => {
        if (event.type !== "TURN_DONE") return {};
        const step = event.step;
        const updates: Partial<TaskContext> = {
          resolveRan: false,
          round: Math.max(context.round, event.round),
          calls: {
            ...context.calls,
            [step]: (context.calls[step] ?? 0) + 1,
          },
          ...(event.commit !== undefined ? { commit: event.commit } : {}),
          pendingTurn: event,
        };
        Object.assign(updates, resetCrash());
        if (params.verdictOwner) updates.verdict = event.verdict;
        if (params.productive && context.cleanlinessRevision) {
          const hasSummary = (event.summary ?? "").trim().length > 0;
          if (event.replies > 0 || hasSummary) {
            updates.cleanlinessJustified = true;
            updates.cleanlinessAccepted = context.cleanlinessRedLines;
          }
        }
        Object.assign(updates, restoreSyncSignalFor(context, step));
        return updates;
      },
    ),

    // ---- flow turn: stage 2 (validate branches) ----
    applyReviewApprove: assign(
      ({ context, event }, params: { index: number; stepId: string }) => {
        if (event.type !== "TURN_DONE") return {};
        const stepIndex = params.index + 1;
        const target =
          context.routes[`${params.stepId}.approve`] ??
          phaseAfterCtx(context, stepIndex);
        return {
          stepIndex,
          gateFix: false,
          gateLastCall: false,
          emptyFixStreak: 0,
          cleanlinessRevision: false,
          cleanlinessJustified: false,
          mergeFix: false,
          changesPending: false,
          pendingChecks: null,
          phase: target,
          dueTarget: target,
        };
      },
    ),
    applyReviewChanges: assign(
      ({ context, event }, params: { index: number; stepId: string }) => {
        if (event.type !== "TURN_DONE") return {};
        const route = context.routes[`${params.stepId}.changes`];
        const adjudicator = context.steps[params.index + 1];
        const adjudicate =
          adjudicator !== undefined &&
          adjudicator.kind === "adjudicate" &&
          adjudicationDueAt(context, params.stepId, adjudicator);
        let target: string;
        let stepIndex: number;
        let round = context.round;
        let fixSource = context.fixSource;
        if (route) {
          target = route;
          stepIndex = 0;
          round = event.round + 1;
          fixSource = { round, step: params.stepId };
        } else if (adjudicate) {
          target = adjudicator.id;
          stepIndex = params.index;
        } else {
          target = context.fixTarget;
          stepIndex = 0;
          round = event.round + 1;
          fixSource = { round, step: params.stepId };
        }
        return {
          gateFix: false,
          gateLastCall: false,
          emptyFixStreak: 0,
          cleanlinessRevision: false,
          cleanlinessJustified: false,
          mergeFix: false,
          pendingChecks: null,
          changesPending: true,
          stepIndex,
          round,
          fixSource,
          phase: target,
          dueTarget: target,
        };
      },
    ),
    applyReviewChangesSignal: assign(
      ({ context, event }, params: { index: number }) => {
        if (event.type !== "TURN_DONE") return {};
        void context;
        return {
          pendingSignal: {
            kind: "invalid-outcome",
            evidence: `changes on the last review call: ${event.summary ?? "no summary"}`,
          },
          signalResume: { kind: "past-step", index: params.index },
          changesPending: false,
          pendingChecks: null,
          phase: "decide",
        };
      },
    ),
    applyReviewRejectPark: assign(
      ({ context, event }, params: { stepId?: string }) => {
        void params;
        if (event.type !== "TURN_DONE") return {};
        void context;
        return {
          park: {
            kind: "change-requests-exhausted",
            detail: event.summary ?? "no summary",
          },
          phase: "parked",
        };
      },
    ),
    applyReviewRejectWithin: assign(
      ({ context, event }, params: { index: number; stepId: string }) => {
        if (event.type !== "TURN_DONE") return {};
        const round = event.round + 1;
        const target =
          context.routes[`${params.stepId}.reject`] ?? context.fixTarget;
        return {
          validateHasFindings: false,
          round,
          stepIndex: 0,
          gateFix: false,
          gateLastCall: false,
          emptyFixStreak: 0,
          cleanlinessRevision: false,
          cleanlinessJustified: false,
          mergeFix: false,
          changesPending: true,
          pendingChecks: null,
          fixSource: { round, step: params.stepId },
          verdict: "changes",
          phase: target,
          dueTarget: target,
        };
      },
    ),
    // QA
    applyQaAccept: assign(
      ({ context, event }, params: { index: number }) => {
        if (event.type !== "TURN_DONE") return {};
        const stepIndex = params.index + 1;
        const next = context.steps[stepIndex];
        const checksNext = !next || next.isAcceptance;
        const judged =
          checksNext &&
          event.tree !== undefined &&
          event.tree === context.lastChecksTree;
        const target =
          checksNext && !judged ? "checks" : phaseAfterCtx(context, stepIndex);
        return {
          stepIndex,
          gateFix: false,
          gateLastCall: false,
          emptyFixStreak: 0,
          cleanlinessRevision: false,
          mergeFix: false,
          changesPending: false,
          pendingChecks:
            checksNext && !judged
              ? { nextIndex: stepIndex, mergeAfter: false }
              : null,
          phase: target,
          dueTarget: target,
        };
      },
    ),
    applyQaChangesSignal: assign(
      ({ context, event }, params: { index: number }) => {
        if (event.type !== "TURN_DONE") return {};
        void context;
        return {
          pendingSignal: {
            kind: "invalid-outcome",
            evidence: `qa changes on the last acceptance call: ${event.summary ?? "no summary"}`,
          },
          signalResume: { kind: "past-step", index: params.index },
          changesPending: false,
          pendingChecks: null,
          phase: "decide",
        };
      },
    ),
    applyQaChangesNoFindings: assign(({ context, event }) => {
      if (event.type !== "TURN_DONE") return {};
      void context;
      return {
        park: {
          kind: "invalid-outcome",
          detail: `qa changes without findings: ${event.summary ?? "no summary"}`,
        },
        phase: "parked",
        changesPending: false,
        pendingChecks: null,
      };
    }),
    applyQaChangesFix: assign(
      ({ context, event }, params: { stepId: string }) => {
        if (event.type !== "TURN_DONE") return {};
        const round = event.round + 1;
        const target =
          context.routes[`${params.stepId}.changes`] ?? context.fixTarget;
        return {
          validateHasFindings: false,
          round,
          stepIndex: 0,
          gateFix: false,
          gateLastCall: false,
          emptyFixStreak: 0,
          cleanlinessRevision: false,
          cleanlinessJustified: false,
          mergeFix: false,
          changesPending: true,
          pendingChecks: null,
          fixSource: { round, step: params.stepId },
          verdict: "changes",
          phase: target,
          dueTarget: target,
        };
      },
    ),
    applyQaInvalid: assign(({ context, event }) => {
      if (event.type !== "TURN_DONE") return {};
      void context;
      return {
        park: {
          kind: "invalid-outcome",
          detail: `qa turn delivered no qa verdict: ${event.summary ?? "no summary"}`,
        },
        phase: "parked",
        changesPending: false,
        pendingChecks: null,
      };
    }),
    // Adjudicator
    applyAdjudicatorChanges: assign(
      ({ context, event }, params: { stepId: string }) => {
        if (event.type !== "TURN_DONE") return {};
        const round = event.round + 1;
        const target =
          context.routes[`${params.stepId}.changes`] ?? context.fixTarget;
        return {
          gateFix: false,
          gateLastCall: false,
          emptyFixStreak: 0,
          cleanlinessRevision: false,
          cleanlinessJustified: false,
          mergeFix: false,
          pendingChecks: null,
          changesPending: true,
          round,
          stepIndex: 0,
          fixSource: { round, step: params.stepId },
          phase: target,
          dueTarget: target,
        };
      },
    ),
    applyAdjudicatorRejectPark: assign(
      ({ context, event }, params: { stepId?: string }) => {
        void params;
        if (event.type !== "TURN_DONE") return {};
        void context;
        return {
          park: {
            kind: "change-requests-exhausted",
            detail: event.summary ?? "no summary",
          },
          phase: "parked",
        };
      },
    ),
    applyAdjudicatorRejectWithin: assign(
      ({ context, event }, params: { stepId: string }) => {
        if (event.type !== "TURN_DONE") return {};
        const round = event.round + 1;
        const target =
          context.routes[`${params.stepId}.reject`] ?? context.fixTarget;
        return {
          validateHasFindings: false,
          round,
          stepIndex: 0,
          gateFix: false,
          gateLastCall: false,
          emptyFixStreak: 0,
          cleanlinessRevision: false,
          cleanlinessJustified: false,
          mergeFix: false,
          changesPending: true,
          pendingChecks: null,
          fixSource: { round, step: params.stepId },
          verdict: "changes",
          phase: target,
          dueTarget: target,
        };
      },
    ),
    applyAdjudicatorInvalid: assign(({ context, event }) => {
      if (event.type !== "TURN_DONE") return {};
      void context;
      return {
        park: {
          kind: "invalid-outcome",
          detail: `adjudicate turn delivered no review verdict: ${event.summary ?? "no summary"}`,
        },
        phase: "parked",
        changesPending: false,
        pendingChecks: null,
      };
    }),
    // Productive
    applyProductiveAdvance: assign(
      ({ context, event }, params: { index: number }) => {
        if (event.type !== "TURN_DONE") return {};
        const stepIndex = params.index + 1;
        const next = context.steps[stepIndex];
        let target: string;
        let pendingChecks: PendingChecksLite | null;
        if (!next || next.isAcceptance) {
          pendingChecks = {
            nextIndex: stepIndex,
            mergeAfter: context.mergeFix,
          };
          target = "checks";
        } else {
          pendingChecks = null;
          target = next.id;
        }
        return {
          stepIndex,
          changesPending: false,
          pendingChecks,
          phase: target,
          dueTarget: target,
        };
      },
    ),
    // No-outcome / invalid-outcome configurable route
    applyNoOutcomeRoute: assign(
      ({ context, event }, params: { target: string; index: number }) => {
        if (event.type !== "TURN_DONE") return {};
        return {
          ...(params.index >= 0 ? { stepIndex: params.index } : {}),
          pendingChecks: null,
          phase: params.target,
          dueTarget: params.target,
        };
      },
    ),
    // Commit state budget check for a due acceptance step
    assignBudgetSignalForDue: assign(({ context }) => {
      const target = context.dueTarget;
      if (!target) return {};
      const index = stepIndexIn(context, target);
      if (index < 0) return {};
      return {
        pendingSignal: {
          kind: "change-requests-exhausted",
          evidence: budgetEvidence(context, target),
        },
        signalResume: { kind: "past-step", index },
        phase: "decide",
      };
    }),
    // Acceptance state budget check (raiseBudgetSignal on landing)
    assignBudgetSignalForStep: assign(
      ({ context }, params: { stepId: string }) => {
        const index = stepIndexIn(context, params.stepId);
        if (index < 0) return {};
        return {
          pendingSignal: {
            kind: "change-requests-exhausted",
            evidence: budgetEvidence(context, params.stepId),
          },
          signalResume: { kind: "past-step", index },
          phase: "decide",
        };
      },
    ),

    // ---- checks ----
    drainPendingChecks: assign(({ context }) => {
      const pending = context.pendingChecks;
      if (!pending) return {};
      return {
        cleanlinessRevision: false,
        gateFix: false,
        gateLastCall: false,
        emptyFixStreak: 0,
        stepIndex: pending.nextIndex,
        phase: drainPhaseCtx(context, pending),
        pendingChecks: null,
      };
    }),
    applyChecksFirstRedSignal: assign(({ context, event }) => {
      if (event.type !== "CHECKS_RED") return {};
      const pending = context.pendingChecks;
      if (!pending) return {};
      const names = event.names.join(", ") || "failing checks";
      return {
        cleanlinessRevision: false,
        pendingSignal: {
          kind: "gates",
          evidence: `task checks red on first run: ${names}`,
        },
        signalResume: { kind: "checks", pending },
        gateFix: false,
        gateLastCall: false,
        gateFailure: event.detail,
        gateRed: event.names,
        mergeFix: false,
        pendingChecks: null,
        phase: "decide",
      };
    }),
    applyChecksExhaustedRedSignal: assign(({ context, event }) => {
      if (event.type !== "CHECKS_RED") return {};
      const pending = context.pendingChecks;
      if (!pending) return {};
      const count = context.gateFixCount + 1;
      const spent = count - 1;
      const names = event.names.join(", ") || "failing checks";
      return {
        cleanlinessRevision: false,
        gateFixCount: count,
        pendingSignal: {
          kind: "gates",
          evidence: `task checks red after ${spent} fix turn${spent === 1 ? "" : "s"}: ${names}`,
        },
        signalResume: { kind: "checks", pending },
        gateFix: false,
        gateLastCall: false,
        gateFailure: event.detail,
        gateRed: event.names,
        mergeFix: false,
        pendingChecks: null,
        phase: "decide",
      };
    }),
    applyChecksFixTurn: assign(
      ({ context, event }, params: { phase: string }) => {
        if (event.type !== "CHECKS_RED") return {};
        const count = context.gateFixCount + 1;
        return {
          cleanlinessRevision: false,
          gateFixCount: count,
          gateFix: true,
          gateLastCall: count > context.checksBound,
          gateFailure: event.detail,
          gateRed: event.names,
          mergeFix: false,
          stepIndex: 0,
          pendingChecks: null,
          phase: params.phase,
        };
      },
    ),
    applyCleanlinessDrain: assign(({ context }) => {
      const pending = context.pendingChecks;
      if (!pending) return {};
      return {
        cleanlinessRevision: false,
        gateFix: false,
        gateLastCall: false,
        emptyFixStreak: 0,
        stepIndex: pending.nextIndex,
        phase: drainPhaseCtx(context, pending),
        pendingChecks: null,
      };
    }),
    applyCleanlinessRevision: assign(
      ({ context, event }, params: { phase: string }) => {
        if (event.type !== "CHECKS_CLEANLINESS") return {};
        void context;
        return {
          cleanlinessRevision: true,
          cleanlinessRevised: true,
          cleanlinessRedLines: event.lines,
          gateFix: false,
          gateLastCall: false,
          emptyFixStreak: 0,
          gateFailure: event.detail,
          gateRed: event.names,
          stepIndex: 0,
          phase: params.phase,
          pendingChecks: null,
        };
      },
    ),
    assignChecksCrashRepeat: assign(({ context }) => ({
      lastInfraStep: "checks",
      infraRepeatCount: nextCrashCount(context, "checks"),
    })),
    assignChecksCrashSignal: assign(({ event }) => {
      if (event.type !== "CHECKS_CRASH") return {};
      const detail = `${event.stopCause}${event.details ? `: ${event.details}` : ""}`;
      return {
        pendingSignal: {
          kind: "infra",
          evidence: `checks reported ${detail} twice`,
        },
        signalResume: { kind: "retry-step", step: "checks" },
        phase: "decide",
      };
    }),

    // ---- merge ----
    assignMergeGateFix: assign(
      ({ context, event }, params: { phase: string }) => {
        if (event.type !== "MERGE_GATES") return {};
        const count = context.gateFixCount + 1;
        return {
          gateFixCount: count,
          gatesFailures: context.gatesFailures + 1,
          emptyFixStreak: 0,
          gateFix: true,
          gateLastCall: count > context.checksBound,
          mergeFix: true,
          gateFailure: event.failureText ?? event.detail,
          gateRed: event.names.length > 0 ? event.names : undefined,
          changesPending: false,
          stepIndex: 0,
          pendingChecks: null,
          phase: params.phase,
        };
      },
    ),
    assignMergeGateSignal: assign(({ context, event }) => {
      if (event.type !== "MERGE_GATES") return {};
      const gateFailure = event.failureText ?? event.detail;
      return {
        gateFixCount: context.gateFixCount + 1,
        gatesFailures: context.gatesFailures + 1,
        emptyFixStreak: 0,
        gateFailure,
        gateRed: event.names.length > 0 ? event.names : undefined,
        pendingSignal: {
          kind: "gates",
          evidence: `merge gates red after the gate fix: ${gateFailure}`,
        },
        signalResume: { kind: "merge" },
        gateFix: false,
        gateLastCall: false,
        mergeFix: false,
        pendingChecks: null,
        phase: "decide",
      };
    }),
    assignMergeConflictResolve: assign({
      gateFix: false,
      gateLastCall: false,
      mergeFix: false,
      changesPending: false,
      pendingChecks: null,
      phase: "resolve",
    }),
    assignMergeConflictSignal: assign(({ context, event }) => {
      if (event.type !== "MERGE_CONFLICT") return {};
      return {
        pendingSignal: {
          kind: "conflict",
          evidence: `${context.resolveRan ? "the merge conflicted again after its resolve turn" : "the merge conflicted and the flow has no resolve step"}: ${event.detail}`,
        },
        signalResume: { kind: "merge" },
        phase: "decide",
      };
    }),
    assignMergeConflictRoute: assign(
      ({ event }, params: { phase: string; stepIndex: number }) => {
        if (event.type !== "MERGE_CONFLICT") return {};
        return {
          gateFix: false,
          gateLastCall: false,
          mergeFix: false,
          changesPending: false,
          pendingChecks: null,
          stepIndex: params.stepIndex,
          phase: params.phase,
        };
      },
    ),
    assignMergeFailedPark: assign(({ event }) => {
      if (event.type !== "MERGE_FAILED") return {};
      return {
        park: { kind: event.parkKind, detail: event.detail },
        phase: "parked",
      };
    }),

    // ---- resolve ----
    applyResolveOutside: assign(
      ({ context, event }, params: { phase: string; index: number }) => {
        return {
          resolveRan: true,
          ...(event.type === "RESOLVE_TURN" && event.commit !== undefined
            ? { commit: event.commit }
            : event.type === "RESOLVE_SCRIPT" && event.commit !== undefined
              ? { commit: event.commit }
              : {}),
          round: Math.max(context.round, event.round + 1),
          stepIndex: params.index,
          phase: params.phase,
          pendingChecks: null,
          gateFix: false,
          gateLastCall: false,
          mergeFix: false,
          changesPending: false,
          emptyFixStreak: 0,
        };
      },
    ),
    applyResolveEmpty: assign(({ context, event }) => ({
      resolveRan: true,
      ...(event.type === "RESOLVE_TURN" && event.commit !== undefined
        ? { commit: event.commit }
        : event.type === "RESOLVE_SCRIPT" && event.commit !== undefined
          ? { commit: event.commit }
          : {}),
      pendingChecks: { nextIndex: context.steps.length, mergeAfter: true },
      phase: "checks",
      gateFix: false,
      gateLastCall: false,
      mergeFix: false,
      changesPending: false,
      emptyFixStreak: 0,
    })),
    applyResolveStuck: assign(({ context, event }) => {
      const outside =
        event.type === "RESOLVE_TURN" || event.type === "RESOLVE_SCRIPT"
          ? event.outside.join(", ")
          : "";
      void context;
      return {
        resolveRan: true,
        ...(event.type === "RESOLVE_TURN" && event.commit !== undefined
          ? { commit: event.commit }
          : {}),
        park: {
          kind: "stuck",
          detail: `resolve changed files outside the conflict set and the flow has no acceptance step: ${outside}`,
        },
        phase: "parked",
        gateFix: false,
        gateLastCall: false,
        mergeFix: false,
        changesPending: false,
        emptyFixStreak: 0,
      };
    }),

    // ---- generic failure events (flow steps and resolve) ----
    prepareFlowFailure: assign(({ context, event }) => {
      if (!("step" in event)) return {};
      const step = event.step;
      const round =
        "round" in event && typeof event.round === "number"
          ? event.round
          : context.round;
      const commit =
        "commit" in event && typeof event.commit === "string"
          ? event.commit
          : undefined;
      return {
        ...resetCrash(),
        resolveRan: false,
        round: Math.max(context.round, round),
        calls: {
          ...context.calls,
          [step]: (context.calls[step] ?? 0) + 1,
        },
        ...(commit !== undefined ? { commit } : {}),
      };
    }),
    parkRefused: assign(({ event }) => {
      if (event.type !== "TURN_REFUSED") return {};
      return {
        park: { kind: "refused", detail: event.refusalDetails ?? "no details" },
        phase: "parked",
      };
    }),
    parkBlocked: assign(({ event }) => {
      if (event.type !== "TURN_BLOCKED") return {};
      return {
        park: { kind: "blocked", detail: event.summary ?? "no summary" },
        phase: "parked",
      };
    }),
    parkFailed: assign(({ event }) => {
      if (event.type !== "TURN_FAILED") return {};
      return {
        park: { kind: "failed", detail: event.summary ?? "no summary" },
        phase: "parked",
      };
    }),
    assignContainmentSignal: assign(({ context, event }) => {
      if (event.type !== "TURN_CONTAINMENT") return {};
      const index = stepIndexIn(context, event.step);
      const restored = restoreSyncSignalFor(context, event.step);
      return {
        ...restored,
        pendingSignal: {
          kind: "containment",
          evidence: event.containmentDetail,
        },
        signalResume: { kind: "past-step", index: Math.max(0, index) },
        phase: "decide",
      };
    }),
    assignOverflowSignal: assign(({ event }) => {
      if (event.type !== "TURN_INFRA") return {};
      return {
        pendingSignal: {
          kind: "overflow",
          evidence: `overflow in ${event.step}${event.details ? `: ${event.details}` : ""}`,
        },
        signalResume: { kind: "retry-step", step: event.step },
        phase: "decide",
      };
    }),
    assignCrashRepeat: assign(({ context, event }) => {
      if (!("step" in event)) return {};
      const step = event.step;
      return {
        lastInfraStep: step,
        infraRepeatCount: nextCrashCount(context, step),
        ...(event.type === "TURN_INFRA"
          ? { lastAgentCrashStep: step }
          : {}),
      };
    }),
    assignInfraSignal: assign(({ event }) => {
      if (!("step" in event)) return {};
      const step = event.step;
      const detail =
        event.type === "TURN_INFRA" || event.type === "SCRIPT_CRASH"
          ? `${event.stopCause}${event.details ? `: ${event.details}` : ""}`
          : "infra";
      return {
        pendingSignal: {
          kind: "infra",
          evidence: `${step} reported ${detail} twice`,
        },
        signalResume: { kind: "retry-step", step },
        phase: "decide",
      };
    }),
    clearLastAgentCrashStep: assign({ lastAgentCrashStep: undefined }),
    assignScriptCrashRepeat: assign(({ context, event }) => {
      if (event.type !== "SCRIPT_CRASH") return {};
      return {
        lastInfraStep: event.step,
        infraRepeatCount: nextCrashCount(context, event.step),
      };
    }),

    // ---- decide state ----
    decideBumpOnly: assign(({ context }) => ({
      decideCalls: context.decideCalls + 1,
    })),
    decideRefusedPark: assign(({ context, event }) => {
      if (event.type !== "DECIDE_TURN") return {};
      return {
        decideCalls: context.decideCalls + 1,
        pendingSignal: null,
        signalResume: null,
        round: Math.max(context.round, event.round),
        ...(event.commit !== undefined ? { commit: event.commit } : {}),
        park: { kind: "refused", detail: event.refusalDetails ?? "no details" },
        phase: "parked",
      };
    }),
    decideBlockedPark: assign(({ context, event }) => {
      if (event.type !== "DECIDE_TURN") return {};
      return {
        decideCalls: context.decideCalls + 1,
        pendingSignal: null,
        signalResume: null,
        round: Math.max(context.round, event.round),
        ...(event.commit !== undefined ? { commit: event.commit } : {}),
        park: { kind: "blocked", detail: event.summary ?? "no summary" },
        phase: "parked",
      };
    }),
    decideFailedPark: assign(({ context, event }) => {
      if (event.type !== "DECIDE_TURN") return {};
      return {
        decideCalls: context.decideCalls + 1,
        pendingSignal: null,
        signalResume: null,
        round: Math.max(context.round, event.round),
        ...(event.commit !== undefined ? { commit: event.commit } : {}),
        park: { kind: "failed", detail: event.summary ?? "no summary" },
        phase: "parked",
      };
    }),
    decideNoStatusPark: assign(({ context, event }) => {
      if (event.type !== "DECIDE_TURN") return {};
      const signal = context.pendingSignal;
      if (!signal) return {};
      return {
        decideCalls: context.decideCalls + 1,
        pendingSignal: null,
        signalResume: null,
        round: Math.max(context.round, event.round),
        ...(event.commit !== undefined ? { commit: event.commit } : {}),
        park: {
          kind: signal.kind,
          detail: `${signal.evidence}; the decider settled no outcome`,
        },
        phase: "parked",
      };
    }),
    decideApprove: assign(({ context, event }) => {
      if (event.type !== "DECIDE_TURN") return {};
      const resume = context.signalResume;
      const updates: Partial<TaskContext> = {
        decideCalls: context.decideCalls + 1,
        pendingSignal: null,
        signalResume: null,
        round: Math.max(context.round, event.round),
        ...(event.commit !== undefined ? { commit: event.commit } : {}),
      };
      if (resume?.kind === "checks") {
        const pending = resume.pending;
        Object.assign(updates, {
          stepIndex: pending.nextIndex,
          pendingChecks: null,
          cleanlinessRevision: false,
          gateFix: false,
          gateLastCall: false,
          emptyFixStreak: 0,
          phase: drainPhaseCtx(context, pending),
        });
      } else if (resume?.kind === "retry-step") {
        const index = stepIndexIn(context, resume.step);
        updates.stepIndex = index >= 0 ? index : context.stepIndex;
        updates.phase = resume.step;
        if (resume.step !== "checks") updates.pendingChecks = null;
      } else if (resume?.kind === "merge") {
        Object.assign(updates, {
          gateFix: false,
          gateLastCall: false,
          mergeFix: false,
          changesPending: false,
          pendingChecks: null,
          phase: "merge",
        });
      } else {
        const index =
          resume?.kind === "past-step" ? resume.index : context.stepIndex;
        const stepIndex = index + 1;
        const next = context.steps[stepIndex];
        updates.changesPending = false;
        updates.stepIndex = stepIndex;
        if (!next || next.isAcceptance) {
          updates.pendingChecks = {
            nextIndex: stepIndex,
            mergeAfter: context.mergeFix,
          };
          updates.phase = "checks";
        } else {
          updates.pendingChecks = null;
          updates.phase = next.id;
        }
      }
      return updates;
    }),
    decideChangesLastPark: assign(({ context, event }) => {
      if (event.type !== "DECIDE_TURN") return {};
      return {
        decideCalls: context.decideCalls + 1,
        pendingSignal: null,
        signalResume: null,
        round: Math.max(context.round, event.round),
        ...(event.commit !== undefined ? { commit: event.commit } : {}),
        park: {
          kind: "invalid-outcome",
          detail: `changes on the last decide call: ${event.summary ?? "no summary"}`,
        },
        phase: "parked",
      };
    }),
    decideChangesGates: assign(
      ({ context, event }, params: { phase: string }) => {
        if (event.type !== "DECIDE_TURN") return {};
        const resume = context.signalResume;
        return {
          decideCalls: context.decideCalls + 1,
          pendingSignal: null,
          signalResume: null,
          round: Math.max(context.round, event.round),
          ...(event.commit !== undefined ? { commit: event.commit } : {}),
          gateFixCount: 1,
          emptyFixStreak: 0,
          gateFix: true,
          gateLastCall: false,
          mergeFix: resume?.kind === "merge",
          changesPending: false,
          cleanlinessRevision: false,
          pendingChecks: null,
          stepIndex: 0,
          phase: params.phase,
        };
      },
    ),
    decideChangesFixRound: assign(({ context, event }) => {
      if (event.type !== "DECIDE_TURN") return {};
      const resume = context.signalResume;
      const target = fixRoundTargetPhase(context, resume);
      const grants = { ...context.grants };
      if (resume?.kind === "past-step") {
        const granted = context.steps[resume.index];
        if (granted) grants[granted.id] = (grants[granted.id] ?? 0) + 1;
      }
      return {
        decideCalls: context.decideCalls + 1,
        pendingSignal: null,
        signalResume: null,
        round: event.round + 1,
        ...(event.commit !== undefined ? { commit: event.commit } : {}),
        grants,
        verdict: "changes",
        validateHasFindings: false,
        stepIndex: 0,
        gateFix: false,
        gateLastCall: false,
        emptyFixStreak: 0,
        cleanlinessRevision: false,
        cleanlinessJustified: false,
        mergeFix: false,
        changesPending: true,
        pendingChecks: null,
        fixSource: undefined,
        phase: target,
      };
    }),
    decideRejectPark: assign(({ context, event }) => {
      if (event.type !== "DECIDE_TURN") return {};
      const signal = context.pendingSignal;
      if (!signal) return {};
      return {
        decideCalls: context.decideCalls + 1,
        pendingSignal: null,
        signalResume: null,
        round: Math.max(context.round, event.round),
        ...(event.commit !== undefined ? { commit: event.commit } : {}),
        park: {
          kind: signal.kind,
          detail: `${signal.evidence}; the decider rejected: ${event.summary ?? "no summary"}`,
        },
        phase: "parked",
      };
    }),
    decideInvalidPark: assign(({ context, event }) => {
      if (event.type !== "DECIDE_TURN") return {};
      return {
        decideCalls: context.decideCalls + 1,
        pendingSignal: null,
        signalResume: null,
        round: Math.max(context.round, event.round),
        ...(event.commit !== undefined ? { commit: event.commit } : {}),
        park: {
          kind: "invalid-outcome",
          detail: `decide turn delivered no review verdict: ${event.summary ?? "no summary"}`,
        },
        phase: "parked",
      };
    }),
    // decide-step infra failure reactions
    decideOverflowPark: assign(({ context, event }) => {
      if (event.type !== "TURN_INFRA") return {};
      const signal = context.pendingSignal;
      return {
        park: {
          kind: signal?.kind ?? "overflow",
          detail: `${signal?.evidence ?? "no signal"}; the decide turn overflowed`,
        },
        phase: "parked",
      };
    }),
    decideCrashRepeat: assign(({ context, event }) => {
      if (event.type !== "TURN_INFRA") return {};
      return {
        lastInfraStep: "decide",
        infraRepeatCount: nextCrashCount(context, "decide"),
        lastAgentCrashStep: "decide",
      };
    }),
    decideCrashTwicePark: assign(({ context, event }) => {
      if (event.type !== "TURN_INFRA") return {};
      const signal = context.pendingSignal;
      const detail = `${event.stopCause}${event.details ? `: ${event.details}` : ""}`;
      return {
        lastInfraStep: "decide",
        infraRepeatCount: nextCrashCount(context, "decide"),
        lastAgentCrashStep: "decide",
        park: {
          kind: signal?.kind ?? "infra",
          detail: `${signal?.evidence ?? detail}; the decide turn stopped twice`,
        },
        phase: "parked",
      };
    }),
    // terminal records
    markDone: assign(({ context, event }) => {
      const commit =
        (event.type === "TERMINAL_FINISH" || event.type === "MERGE_OK") &&
        event.commit !== undefined
          ? event.commit
          : undefined;
      void context;
      return {
        ...(commit !== undefined ? { commit } : {}),
        phase: "done",
      };
    }),
  },
});

// ---------------------------------------------------------------------------
// Machine configuration from a FlowDefinition
// ---------------------------------------------------------------------------

function stateTarget(phase: string): string {
  return `#task.active.${phase}`;
}

function validateRoutes(flow: TaskFlow, meta: FlowMeta): void {
  const routes = flow.routes ?? {};
  const stepIds = new Set(meta.steps.map((s) => s.id));
  for (const [key, target] of Object.entries(routes)) {
    if (target === undefined) continue;
    const stepKey =
      key === "fixTarget" ||
      key === "checks.red" ||
      key === "checks.cleanliness" ||
      key === "merge.gates" ||
      key === "merge.conflict" ||
      key === "sync.conflict" ||
      /\.(changes|reject|noOutcome)$/.test(key);
    if (stepKey && !stepIds.has(target))
      throw new Error(
        `route ${key} names unknown step ${JSON.stringify(target)}`,
      );
  }
}

function validateFor(
  step: FlowStepMeta,
  index: number,
  meta: FlowMeta,
  routes: FlowRoutes,
): Record<string, unknown> {
  const noOutcomeRoute = routes[`${step.id}.noOutcome`];
  const routeIdx =
    noOutcomeRoute !== undefined
      ? meta.steps.findIndex((s) => s.id === noOutcomeRoute)
      : -1;
  const commitTarget = `#task.active.${step.id}.commit`;
  const routeTransition =
    noOutcomeRoute !== undefined
      ? [
          {
            guard: {
              type: "pendingNoValidOutcome" as const,
              params: { kind: step.kind },
            },
            target: commitTarget,
            actions: [
              {
                type: "applyNoOutcomeRoute",
                params: { target: noOutcomeRoute, index: routeIdx },
              },
              "incrementChangeRequest",
            ],
          },
        ]
      : [];

  if (step.kind === "productive") {
    return {
      always: [
        ...routeTransition,
        {
          target: commitTarget,
          actions: [
            { type: "applyProductiveAdvance", params: { index, stepId: step.id } },
            "incrementChangeRequest",
          ],
        },
      ],
    };
  }
  if (step.kind === "qa") {
    return {
      always: [
        ...routeTransition,
        {
          guard: "turnQaAccept",
          target: commitTarget,
          actions: [
            { type: "applyQaAccept", params: { index, stepId: step.id } },
            "incrementChangeRequest",
          ],
        },
        {
          guard: {
            type: "turnQaChangesLastCall" as const,
            params: { stepId: step.id },
          },
          target: "#task.active.signalPending",
          actions: [
            { type: "applyQaChangesSignal", params: { index } },
            "incrementChangeRequest",
            "raiseSignalPending",
          ],
        },
        {
          guard: "turnQaChangesEmptyFindings",
          target: "#task.parked",
          actions: ["applyQaChangesNoFindings", "incrementChangeRequest"],
        },
        {
          guard: "turnQaChanges",
          target: commitTarget,
          actions: [
            { type: "applyQaChangesFix", params: { stepId: step.id } },
            "incrementChangeRequest",
          ],
        },
        {
          target: "#task.parked",
          actions: ["applyQaInvalid", "incrementChangeRequest"],
        },
      ],
    };
  }
  if (step.kind === "review") {
    return {
      always: [
        ...routeTransition,
        {
          guard: "turnVerdictApprove",
          target: commitTarget,
          actions: [
            { type: "applyReviewApprove", params: { index, stepId: step.id } },
            "incrementChangeRequest",
          ],
        },
        {
          guard: {
            type: "turnVerdictChangesLastCall" as const,
            params: { stepId: step.id },
          },
          target: "#task.active.signalPending",
          actions: [
            { type: "applyReviewChangesSignal", params: { index } },
            "incrementChangeRequest",
            "raiseSignalPending",
          ],
        },
        {
          guard: "turnVerdictChanges",
          target: commitTarget,
          actions: [
            { type: "applyReviewChanges", params: { index, stepId: step.id } },
            "incrementChangeRequest",
          ],
        },
        {
          guard: {
            type: "turnVerdictRejectLastCall" as const,
            params: { stepId: step.id },
          },
          target: "#task.parked",
          actions: [
            { type: "applyReviewRejectPark", params: { stepId: step.id } },
            "incrementChangeRequest",
          ],
        },
        {
          guard: "turnVerdictReject",
          target: commitTarget,
          actions: [
            {
              type: "applyReviewRejectWithin",
              params: { index, stepId: step.id },
            },
            "incrementChangeRequest",
          ],
        },
        {
          guard: {
            type: "acceptanceBudgetSpent" as const,
            params: { stepId: step.id },
          },
          target: "#task.active.signalPending",
          actions: [
            { type: "assignBudgetSignalForStep", params: { stepId: step.id } },
            "raiseSignalPending",
          ],
        },
      ],
    };
  }
  // adjudicate (legacy single-review adjudication)
  return {
    always: [
      ...routeTransition,
      {
        guard: "turnVerdictApprove",
        target: commitTarget,
        actions: [
          { type: "applyReviewApprove", params: { index, stepId: step.id } },
          "incrementChangeRequest",
        ],
      },
      {
        guard: "turnVerdictChanges",
        target: commitTarget,
        actions: [
          { type: "applyAdjudicatorChanges", params: { stepId: step.id } },
          "incrementChangeRequest",
        ],
      },
      {
        guard: {
          type: "turnVerdictRejectLastCall" as const,
          params: { stepId: step.id },
        },
        target: "#task.parked",
        actions: [
          {
            type: "applyAdjudicatorRejectPark",
            params: { stepId: step.id },
          },
          "incrementChangeRequest",
        ],
      },
      {
        guard: "turnVerdictReject",
        target: commitTarget,
        actions: [
          {
            type: "applyAdjudicatorRejectWithin",
            params: { stepId: step.id },
          },
          "incrementChangeRequest",
        ],
      },
      {
        target: "#task.parked",
        actions: ["applyAdjudicatorInvalid", "incrementChangeRequest"],
      },
    ],
  };
}

function commitTargets(meta: FlowMeta): string[] {
  return [...new Set([...meta.steps.map((s) => s.id), "checks", "merge", "finish"])];
}

function buildCommitState(
  step: FlowStepMeta,
  meta: FlowMeta,
): Record<string, unknown> {
  return {
    meta: { reducerPhase: step.id, kernel: "commit" },
    always: [
      {
        guard: "dueTargetBudgetSpent",
        target: "#task.active.signalPending",
        actions: ["assignBudgetSignalForDue", "raiseSignalPending"],
      },
      {
        guard: "hasPendingSignal",
        target: "#task.active.signalPending",
        actions: ["raiseSignalPending"],
      },
    ],
    on: {
      COMMIT_RECORD: commitTargets(meta).map((target) => ({
        guard: { type: "dueTargetIs" as const, params: { target } },
        target: stateTarget(target),
        actions: ["recordCommitTree"],
      })),
      "*": commitTargets(meta).map((target) => ({ guard: { type: "dueTargetIs", params: { target } }, target: stateTarget(target), actions: ["replayEvent"] })),
    },
  };
}

/**
 * The reusable per-agent-step compound sub-machine:
 *   sync -> turn -> validate -> commit
 * A clean pre-turn sync leaves no record, so the turn record itself advances
 * sync/turn into validate; a recorded sync conflict is handled on the parent
 * `active` state and routes to the configured fix target.
 */
function buildAgentStep(
  step: FlowStepMeta,
  index: number,
  meta: FlowMeta,
  routes: FlowRoutes,
): Record<string, unknown> {
  const stepId = step.id;
  return {
    id: `task.active.${stepId}`,
    type: "compound",
    initial: "sync",
    meta: {
      reducerPhase: stepId,
      kernel: "agentStep",
      stepKind: step.kind,
      bound: step.bound,
    },
    states: {
      sync: {
        id: `task.active.${stepId}.sync`,
        meta: { kernel: "pre-turn-sync" },
        always: step.isAcceptance
          ? [
              {
                guard: {
                  type: "acceptanceBudgetSpent" as const,
                  params: { stepId },
                },
                target: "#task.active.signalPending",
                actions: [
                  { type: "assignBudgetSignalForStep", params: { stepId } },
                  "raiseSignalPending",
                ],
              },
            ]
          : [],
        on: { SYNC_OK: "turn" },
      },
      turn: { id: `task.active.${stepId}.turn`, meta: { kernel: "turn" } },
      validate: {
        id: `task.active.${stepId}.validate`,
        meta: { kernel: "validate", reducerPhase: stepId },
        ...validateFor(step, index, meta, routes),
      },
      commit: {
        ...buildCommitState(step, meta),
        id: `task.active.${stepId}.commit`,
      },
    },
    on: {
      TURN_DONE: {
        guard: { type: "turnEventForStep", params: { stepId } },
        target: `#task.active.${stepId}.validate`,
        actions: [
          {
            type: "prepareFlowTurn",
            params: {
              verdictOwner:
                step.kind === "review" || step.kind === "adjudicate",
              productive: step.kind === "productive",
            },
          },
        ],
      },
    },
  };
}

function drainTargets(meta: FlowMeta): string[] {
  const targets = new Set<string>();
  for (let i = 0; i <= meta.steps.length; i += 1) {
    for (const kind of ["development", "spike"] as const) {
      targets.add(phaseAfterIndex(meta, i, kind));
    }
  }
  targets.add("merge");
  targets.add("finish");
  return [...targets];
}

function resolveHandlers(meta: FlowMeta): Record<string, unknown> {
  const accIdx = meta.steps.findIndex((s) => s.isAcceptance);
  const accStep = accIdx >= 0 ? meta.steps[accIdx]! : undefined;
  const outsideTransition = accStep
    ? {
        guard: "resolveHasOutside",
        target: stateTarget(accStep.id),
        actions: [
          {
            type: "applyResolveOutside",
            params: { phase: accStep.id, index: accIdx },
          },
        ],
      }
    : {
        guard: "resolveHasOutside",
        target: "#task.parked",
        actions: ["applyResolveStuck"],
      };
  const emptyTransition = {
    target: "#task.active.checks",
    actions: ["applyResolveEmpty"],
  };
  return {
    RESOLVE_TURN: [
      { ...outsideTransition, actions: ["resetCrashTracking", ...outsideTransition.actions] },
      { ...emptyTransition, actions: ["resetCrashTracking", ...emptyTransition.actions] },
    ],
    RESOLVE_SCRIPT: [
      { ...outsideTransition },
      { ...emptyTransition },
    ],
  };
}

function decideHandlers(
  meta: FlowMeta,
  routes: FlowRoutes,
): unknown[] {
  const fixTarget = routes.fixTarget ?? meta.firstStep;
  const checksFixTarget = routes["checks.red"] ?? fixTarget;
  const mergeFixTarget = routes["merge.gates"] ?? fixTarget;
  const approveTargets = [
    ...new Set([
      ...meta.steps.map((s) => s.id),
      "checks",
      "merge",
      "finish",
      "resolve",
    ]),
  ];
  const fixRoundTargets = [
    ...new Set([
      fixTarget,
      ...Object.entries(routes)
        .filter(([key]) => key.endsWith(".changes"))
        .map(([, value]) => value)
        .filter((value): value is string => value !== undefined),
    ]),
  ];
  const transitions = [
    {
      guard: "noPendingSignal",
      actions: ["incrementChangeRequest", "decideBumpOnly"],
    },
    {
      guard: "decideRefused",
      target: "#task.parked",
      actions: ["decideRefusedPark"],
    },
    {
      guard: "decideBlocked",
      target: "#task.parked",
      actions: ["decideBlockedPark"],
    },
    {
      guard: "decideFailed",
      target: "#task.parked",
      actions: ["decideFailedPark"],
    },
    {
      guard: "decideNoStatus",
      target: "#task.parked",
      actions: ["decideNoStatusPark"],
    },
    ...approveTargets.map((target) => ({
      guard: { type: "decideApprovesTo" as const, params: { target } },
      target: stateTarget(target),
      actions: ["decideApprove"],
    })),
    {
      guard: "decideChangesLastCall",
      target: "#task.parked",
      actions: ["decideChangesLastPark"],
    },
    {
      guard: "decideChangesGatesMerge",
      target: stateTarget(mergeFixTarget),
      actions: [
        { type: "decideChangesGates", params: { phase: mergeFixTarget } },
      ],
    },
    {
      guard: "decideChangesGatesOther",
      target: stateTarget(checksFixTarget),
      actions: [
        { type: "decideChangesGates", params: { phase: checksFixTarget } },
      ],
    },
    ...fixRoundTargets.map((target) => ({
      guard: { type: "decideFixRoundTo" as const, params: { target } },
      target: stateTarget(target),
      actions: ["decideChangesFixRound"],
    })),
    {
      guard: "decideReject",
      target: "#task.parked",
      actions: ["decideRejectPark"],
    },
    {
      target: "#task.parked",
      actions: ["decideInvalidPark"],
    },
  ];
  return transitions.map((transition) => ({
    ...transition,
    actions: ["resetCrashTracking", ...transition.actions],
  }));
}

/**
 * Compile one FlowDefinition (with the PoC's optional `routes`) into an
 * XState v5 machine. Shared guards/actions come from the single setup above.
 */
export function compileTaskFlow(flow: TaskFlow) {
  if (
    (flow as FlowDefinition).dag ||
    flow.steps.some((s) => s.after !== undefined)
  )
    throw new Error("DAG flows (`after` edges) are not modeled by this PoC");
  if (
    flow.steps.some(
      (s) => s.id === "checks" && s.changeRequests !== undefined && s.prompt !== undefined,
    )
  )
    throw new Error("invalid checks step");
  if (
    flow.steps.some(
      (s) =>
        (s.adjudicate !== undefined || s.iterateAuthor !== undefined) &&
        s.iterateAuthor !== undefined,
    )
  )
    throw new Error("validate-review flows are not modeled by this PoC");

  const meta = buildFlowMeta(flow);
  const routes = flow.routes ?? {};
  validateRoutes(flow, meta);
  const kindDefault: TaskKind = "development";
  const fixTarget = routes.fixTarget ?? meta.firstStep;
  const checksFixTarget = routes["checks.red"] ?? fixTarget;
  const mergeFixTarget = routes["merge.gates"] ?? fixTarget;
  const mergeConflictRoute = routes["merge.conflict"];

  const stepStates: Record<string, unknown> = {};
  for (let i = 0; i < meta.steps.length; i += 1) {
    const step = meta.steps[i]!;
    stepStates[step.id] = buildAgentStep(step, i, meta, routes);
  }

  return taskFlowKit.createMachine({
    id: "task",
    context: ({ input }) =>
      initialContext(meta, input?.kind ?? kindDefault, routes),
    initial: "active",
    states: {
      active: {
        id: "task.active",
        initial: meta.firstStep,
        on: {
          SIGNAL_PENDING: [
            {
              guard: "decideBudgetSpent",
              target: "#task.parked",
              actions: ["parkFromSpentSignal"],
            },
            {
              target: "#task.active.decide",
              actions: ["enterDecide"],
            },
          ],
          TERMINAL_PARK: { target: "#task.done", actions: ["markDone"] },
          TERMINAL_CANCEL: { target: "#task.done", actions: ["markDone"] },
          TERMINAL_FINISH: { target: "#task.done", actions: ["markDone"] },
          MERGE_OK: { target: "#task.done", actions: ["markDone"] },
          SYNC_CONFLICT: {
            target: stateTarget(routes["sync.conflict"] ?? fixTarget),
            actions: [
              {
                type: "applySyncConflict",
                params: { phase: routes["sync.conflict"] ?? fixTarget },
              },
            ],
          },
          BASE_ADVANCE: { actions: ["recordBaseAdvance"] },
          COMMIT_RECORD: { actions: ["recordCommitTree"] },
          CHECKS_GREEN: { actions: ["recordGreenTree"] },
          LAUNCH_ONLY: { actions: ["recordAgentLaunchOnly", "resetCrashTracking"] },
          TURN_TRUNCATED: {
            actions: ["incrementChangeRequest", "resetCrashTracking"],
          },
          TURN_CANCELLED: {
            actions: ["incrementChangeRequest", "resetCrashTracking"],
          },
          TURN_INFRA: [
            {
              guard: "infraOverflow",
              target: "#task.active.signalPending",
              actions: [
                "incrementChangeRequest",
                "assignOverflowSignal",
                "raiseSignalPending",
              ],
            },
            {
              guard: "infraRecoverySealed",
              actions: ["incrementChangeRequest"],
            },
            {
              guard: "infraFree",
              actions: ["incrementChangeRequest"],
            },
            {
              guard: "crashRepeatSecond",
              target: "#task.active.signalPending",
              actions: [
                "incrementChangeRequest",
                "assignCrashRepeat",
                "assignInfraSignal",
                "raiseSignalPending",
              ],
            },
            {
              actions: ["incrementChangeRequest", "assignCrashRepeat"],
            },
          ],
          SCRIPT_CRASH: [
            { guard: "scriptCrashMirror", actions: ["clearLastAgentCrashStep"] },
            {
              guard: "crashRepeatSecond",
              target: "#task.active.signalPending",
              actions: [
                "assignScriptCrashRepeat",
                "assignInfraSignal",
                "raiseSignalPending",
              ],
            },
            { actions: ["assignScriptCrashRepeat"] },
          ],
          TURN_REFUSED: {
            target: "#task.parked",
            actions: ["prepareFlowFailure", "parkRefused", "incrementChangeRequest"],
          },
          TURN_BLOCKED: {
            target: "#task.parked",
            actions: ["prepareFlowFailure", "parkBlocked", "incrementChangeRequest"],
          },
          TURN_FAILED: {
            target: "#task.parked",
            actions: ["prepareFlowFailure", "parkFailed", "incrementChangeRequest"],
          },
          TURN_CONTAINMENT: {
            target: "#task.active.signalPending",
            actions: [
              "prepareFlowFailure",
              "assignContainmentSignal",
              "incrementChangeRequest",
              "raiseSignalPending",
            ],
          },
        },
        states: {
          ...stepStates,
          checks: {
            id: "task.active.checks",
            meta: { reducerPhase: "checks", kernel: "gates" },
            on: {
              CHECKS_GREEN: drainTargets(meta).map((target) => ({
                guard: {
                  type: "pendingDrainsTo" as const,
                  params: { target },
                },
                target: stateTarget(target),
                actions: ["recordGreenTree", "drainPendingChecks"],
              })),
              CHECKS_RED: [
                { guard: "evAllInfra", actions: ["noop"] },
                {
                  guard: "checksRedFirst",
                  target: "#task.active.signalPending",
                  actions: [
                    "applyChecksFirstRedSignal",
                    "raiseSignalPending",
                  ],
                },
                {
                  guard: "checksRedExhausted",
                  target: "#task.active.signalPending",
                  actions: [
                    "applyChecksExhaustedRedSignal",
                    "raiseSignalPending",
                  ],
                },
                {
                  guard: "checksRedWithin",
                  target: stateTarget(checksFixTarget),
                  actions: [
                    {
                      type: "applyChecksFixTurn",
                      params: { phase: checksFixTarget },
                    },
                  ],
                },
              ],
              CHECKS_CLEANLINESS: [
                ...drainTargets(meta).map((target) => ({
                  guard: {
                    type: "cleanlinessAcceptedDrainTo" as const,
                    params: { target },
                  },
                  target: stateTarget(target),
                  actions: ["applyCleanlinessDrain"],
                })),
                {
                  guard: "cleanlinessFirstRevision",
                  target: stateTarget(
                    routes["checks.cleanliness"] ?? fixTarget,
                  ),
                  actions: [
                    {
                      type: "applyCleanlinessRevision",
                      params: {
                        phase: routes["checks.cleanliness"] ?? fixTarget,
                      },
                    },
                  ],
                },
              ],
              CHECKS_CRASH: [
                { guard: "checksCrashSealed", actions: ["noop"] },
                {
                  guard: "checksCrashRepeatSecond",
                  target: "#task.active.signalPending",
                  actions: [
                    "assignChecksCrashRepeat",
                    "assignChecksCrashSignal",
                    "raiseSignalPending",
                  ],
                },
                {
                  guard: "checksCrashHasPending",
                  actions: ["assignChecksCrashRepeat"],
                },
              ],
            },
          },
          merge: {
            id: "task.active.merge",
            meta: { reducerPhase: "merge", kernel: "merge" },
            on: {
              MERGE_INFRA: { actions: ["noop"] },
              MERGE_GATES: [
                {
                  guard: "mergeGatesWithin",
                  target: stateTarget(mergeFixTarget),
                  actions: [
                    {
                      type: "assignMergeGateFix",
                      params: { phase: mergeFixTarget },
                    },
                  ],
                },
                {
                  target: "#task.active.signalPending",
                  actions: ["assignMergeGateSignal", "raiseSignalPending"],
                },
              ],
              MERGE_CONFLICT: mergeConflictRoute
                ? [
                    {
                      target: stateTarget(mergeConflictRoute),
                      actions: [
                        {
                          type: "assignMergeConflictRoute",
                          params: {
                            phase: mergeConflictRoute,
                            stepIndex: stepIndexInMeta(
                              meta,
                              mergeConflictRoute,
                            ),
                          },
                        },
                      ],
                    },
                  ]
                : [
                    {
                      guard: "resolveAvailable",
                      target: "#task.active.resolve",
                      actions: ["assignMergeConflictResolve"],
                    },
                    {
                      target: "#task.active.signalPending",
                      actions: [
                        "assignMergeConflictSignal",
                        "raiseSignalPending",
                      ],
                    },
                  ],
              MERGE_FAILED: {
                target: "#task.parked",
                actions: ["assignMergeFailedPark"],
              },
            },
          },
          resolve: {
            id: "task.active.resolve",
            meta: { reducerPhase: "resolve", kernel: "resolve" },
            on: resolveHandlers(meta),
          },
          finish: {
            id: "task.active.finish",
            meta: { reducerPhase: "finish", kernel: "finish" },
          },
          signalPending: { id: "task.active.signalPending", meta: { kernel: "signal" } },
          decide: {
            id: "task.active.decide",
            meta: { reducerPhase: "decide", kernel: "decide" },
            on: {
              DECIDE_TURN: decideHandlers(meta, routes),
              TURN_INFRA: [
                {
                  guard: "infraOverflow",
                  target: "#task.parked",
                  actions: ["incrementChangeRequest", "decideOverflowPark"],
                },
                {
                  guard: "infraRecoverySealed",
                  actions: ["incrementChangeRequest"],
                },
                {
                  guard: "infraFree",
                  actions: ["incrementChangeRequest"],
                },
                {
                  guard: "crashRepeatSecond",
                  target: "#task.parked",
                  actions: ["incrementChangeRequest", "decideCrashTwicePark"],
                },
                {
                  actions: ["incrementChangeRequest", "decideCrashRepeat"],
                },
              ],
            },
          },
        },
      },
      parked: {
        id: "task.parked",
        type: "final",
        meta: { reducerPhase: "parked" },
      },
      done: {
        id: "task.done",
        type: "final",
        meta: { reducerPhase: "done" },
      },
    },
  });
}

function stepIndexInMeta(meta: FlowMeta, stepId: string): number {
  return meta.steps.findIndex((s) => s.id === stepId);
}
