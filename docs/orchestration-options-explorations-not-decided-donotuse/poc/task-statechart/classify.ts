/**
 * recordToEvent: the single place where a StepRecord's fields are interpreted.
 * Every kernel outcome — an agent turn, its stop, a verdict, a checks run, a
 * merge result, a sync conflict or a mechanical commit — becomes one typed
 * event. The statechart only sees these events.
 */
import {
  formatCause,
  isRecoverySealedCrash,
  isTimeoutOrCrashStop,
  upscopeRaised,
} from "../../../../plugins/software-factory/src/kernel/cause.js";
import {
  cleanlinessLines,
  failingChecksText,
  failingNames,
  mergeGateNames,
  redChecksText,
} from "../../../../plugins/software-factory/src/kernel/derive-task-facts.js";
import {
  attributedFailures,
  isInfraCheck,
} from "../../../../plugins/software-factory/src/kernel/gates.js";
import { launchKindOf } from "../../../../plugins/software-factory/src/kernel/metrics.js";
import { DEV_PIPELINE_STEP } from "../../../../plugins/software-factory/src/kernel/dev-cicd-types.js";
import { qaReportOf } from "../../../../plugins/software-factory/src/kernel/qa.js";
import { isValidateReviewStep } from "../../../../plugins/software-factory/src/kernel/review.js";
import type {
  FlowDefinition,
  FlowStep,
  ReviewVerdict,
  StepRecord,
} from "../../../../plugins/software-factory/src/kernel/types.js";
import { flowAgentSteps } from "./model.js";

const FREE_STEPS = new Set([
  "merge-checks",
  "debt",
  "setup",
  "pm-validate",
  DEV_PIPELINE_STEP,
]);

export type OutcomeStatus = "done" | "upscope" | "blocked" | "failed";
export type QaVerdict = "accept" | "changes";

interface TurnFields {
  step: string;
  round: number;
  tree?: string;
  commit?: string;
  base?: string;
  /** recordLaunch counts this record into launches[step].changeRequests. */
  changeRequests: boolean;
  outcomePresent: boolean;
  outcomeStatus?: OutcomeStatus;
  upscope: boolean;
  summary?: string;
  replies: number;
  repairs: number;
  stopKind?: string;
  causeKind?: string;
  causeDetail?: string;
}

export type TaskEvent =
  | { type: "NOOP"; reason: string }
  | { type: "LAUNCH_ONLY"; step: string; changeRequests: boolean }
  | { type: "COMMIT_RECORD"; tree?: string }
  | { type: "BASE_ADVANCE"; tree?: string; headTree?: string }
  | { type: "SYNC_CONFLICT"; detail: string }
  | {
      type: "TURN_DONE";
      step: string;
      round: number;
      tree?: string;
      commit?: string;
      base?: string;
      changeRequests: boolean;
      outcomePresent: boolean;
      outcomeStatus?: OutcomeStatus;
      upscope: boolean;
      summary?: string;
      replies: number;
      repairs: number;
      stopKind?: string;
      causeKind?: string;
      causeDetail?: string;
      verdict?: ReviewVerdict;
      qaVerdict?: QaVerdict;
      qaFindings: string[];
      hasFindings: boolean;
    }
  | ({ type: "TURN_BLOCKED" } & TurnFields)
  | ({ type: "TURN_FAILED" } & TurnFields)
  | ({ type: "TURN_REFUSED"; refusalDetails?: string } & TurnFields)
  | ({ type: "TURN_CONTAINMENT"; containmentDetail: string } & TurnFields)
  | ({ type: "TURN_TRUNCATED" } & TurnFields)
  | ({ type: "TURN_CANCELLED" } & TurnFields)
  | {
      type: "TURN_INFRA";
      step: string;
      round: number;
      tree?: string;
      commit?: string;
      changeRequests: boolean;
      stopCause: string;
      details?: string;
      recoverySealed: boolean;
      crashClass: boolean;
      overflow: boolean;
    }
  | {
      type: "SCRIPT_CRASH";
      step: string;
      stopCause: string;
      details?: string;
    }
  | {
      type: "RESOLVE_TURN";
      round: number;
      tree?: string;
      commit?: string;
      outside: string[];
      changeRequests: boolean;
    }
  | {
      type: "RESOLVE_SCRIPT";
      round: number;
      tree?: string;
      commit?: string;
      outside: string[];
    }
  | {
      type: "DECIDE_TURN";
      round: number;
      tree?: string;
      commit?: string;
      refused: boolean;
      refusalDetails?: string;
      outcomePresent: boolean;
      outcomeStatus?: OutcomeStatus;
      verdict?: ReviewVerdict;
      summary?: string;
      changeRequests: boolean;
    }
  | { type: "CHECKS_GREEN"; tree?: string }
  | {
      type: "CHECKS_RED";
      names: string[];
      detail?: string;
      allInfra: boolean;
    }
  | {
      type: "CHECKS_CLEANLINESS";
      lines: string[];
      names: string[];
      detail?: string;
    }
  | {
      type: "CHECKS_CRASH";
      stopCause: string;
      details?: string;
      recoverySealed: boolean;
    }
  | { type: "MERGE_OK"; commit?: string; tree?: string }
  | {
      type: "MERGE_GATES";
      names: string[];
      failureText?: string;
      detail: string;
    }
  | { type: "MERGE_CONFLICT"; detail: string }
  | { type: "MERGE_FAILED"; parkKind: string; detail: string }
  | { type: "MERGE_INFRA" }
  | { type: "TERMINAL_PARK"; causeKind: string }
  | { type: "TERMINAL_CANCEL"; causeKind?: string }
  | { type: "TERMINAL_FINISH"; commit?: string };

function infraDetail(stop: StepRecord["stop"]): string {
  if (!stop || stop.kind !== "infra") return "infra";
  return `${stop.cause}${stop.details ? `: ${stop.details}` : ""}`;
}

/** recordLaunch's change-request count decision, evaluated where the flow lives. */
function countsChangeRequest(
  rec: StepRecord,
  steps: FlowStep[],
): boolean {
  const kind = rec.launchKind ?? launchKindOf(rec);
  if (kind !== "change-request" && kind !== "qa-finding") return false;
  if (kind === "change-request" && isValidateReviewStep(steps, rec.step))
    return false;
  return true;
}

function commonTurnFields(rec: StepRecord, steps: FlowStep[]): TurnFields {
  const outcome = rec.outcome;
  const status =
    outcome?.status === "done" ||
    outcome?.status === "upscope" ||
    outcome?.status === "blocked" ||
    outcome?.status === "failed"
      ? (outcome.status as OutcomeStatus)
      : undefined;
  const outcomePresent = !!outcome && !!outcome.status;
  const verdict = outcome?.verdict;
  const rawStatus = outcome?.status;
  const base: TurnFields = {
    step: rec.step,
    round: rec.round,
    ...(rec.tree !== undefined ? { tree: rec.tree } : {}),
    ...(rec.commit !== undefined ? { commit: rec.commit } : {}),
    ...(rec.base !== undefined ? { base: rec.base } : {}),
    changeRequests: countsChangeRequest(rec, steps),
    outcomePresent,
    ...(status !== undefined ? { outcomeStatus: status } : {}),
    upscope: upscopeRaised(rec),
    ...(outcome?.summary !== undefined ? { summary: outcome.summary } : {}),
    replies: outcome?.replies?.length ?? 0,
    repairs: 0,
    ...(rec.stop?.kind !== undefined ? { stopKind: rec.stop.kind } : {}),
    ...(rec.cause?.kind !== undefined ? { causeKind: rec.cause.kind } : {}),
    ...(rec.cause?.kind !== undefined ? { causeDetail: rec.cause.detail } : {}),
  };
  void rawStatus;
  void verdict;
  return base;
}

function classifyMerge(rec: StepRecord): TaskEvent {
  // terminalFactFromRecords: any ended merge ok:true is a terminal fact.
  if (rec.ok === true)
    return {
      type: "MERGE_OK",
      ...(rec.commit !== undefined ? { commit: rec.commit } : {}),
      ...(rec.tree !== undefined ? { tree: rec.tree } : {}),
    };
  if (rec.stop?.kind === "infra") return { type: "MERGE_INFRA" };
  if (rec.ok !== false) return { type: "NOOP", reason: "merge-not-false" };
  const cause = rec.cause;
  if (cause?.kind === "gates") {
    const names = [...mergeGateNames(rec)].sort();
    const failureText = redChecksText(rec);
    return {
      type: "MERGE_GATES",
      names,
      detail: cause.detail,
      ...(failureText !== undefined ? { failureText } : {}),
    };
  }
  if (cause?.kind === "conflict")
    return { type: "MERGE_CONFLICT", detail: cause.detail };
  if (cause?.kind === "infra") return { type: "MERGE_INFRA" };
  if (cause?.kind === "no-progress" || cause?.kind === "merge-failed")
    return { type: "MERGE_FAILED", parkKind: cause.kind, detail: cause.detail };
  return {
    type: "MERGE_FAILED",
    parkKind: "merge-failed",
    detail: cause
      ? formatCause(cause)
      : "merge failed without a recorded cause",
  };
}

function classifyChecks(rec: StepRecord): TaskEvent {
  if (
    rec.ok !== true &&
    !rec.outcome?.status &&
    isTimeoutOrCrashStop(rec.stop)
  ) {
    const stop = rec.stop;
    return {
      type: "CHECKS_CRASH",
      stopCause: stop?.kind === "infra" ? stop.cause : "infra",
      ...(stop?.kind === "infra" && stop.details !== undefined
        ? { details: stop.details }
        : {}),
      recoverySealed: isRecoverySealedCrash(rec),
    };
  }
  if (rec.ok === false) {
    const charged = attributedFailures(rec.checks);
    const allInfra = charged.length > 0 && charged.every(isInfraCheck);
    const cleanlinessOnly =
      charged.some((c) => c.name === "cleanliness") &&
      !charged.some((c) => c.name !== "cleanliness");
    if (cleanlinessOnly) {
      return {
        type: "CHECKS_CLEANLINESS",
        lines: cleanlinessLines(charged),
        names: failingNames(charged),
        ...(failingChecksText(charged) !== undefined
          ? { detail: failingChecksText(charged) }
          : {}),
      };
    }
    return {
      type: "CHECKS_RED",
      names: failingNames(charged),
      ...(failingChecksText(charged) !== undefined
        ? { detail: failingChecksText(charged) }
        : {}),
      allInfra,
    };
  }
  return {
    type: "CHECKS_GREEN",
    ...(rec.ok === true && rec.tree !== undefined ? { tree: rec.tree } : {}),
  };
}

function infraFields(rec: StepRecord, steps: FlowStep[]): Extract<TaskEvent, { type: "TURN_INFRA" }> {
  const stop = rec.stop;
  const cause = stop?.kind === "infra" ? stop.cause : "infra";
  const details = stop?.kind === "infra" ? stop.details : undefined;
  return {
    type: "TURN_INFRA",
    step: rec.step,
    round: rec.round,
    ...(rec.tree !== undefined ? { tree: rec.tree } : {}),
    ...(rec.commit !== undefined ? { commit: rec.commit } : {}),
    changeRequests: countsChangeRequest(rec, steps),
    stopCause: cause,
    ...(details !== undefined ? { details } : {}),
    recoverySealed: isRecoverySealedCrash(rec),
    crashClass: isTimeoutOrCrashStop(stop),
    overflow: cause === "overflow",
  };
}

function classifyDecide(rec: StepRecord, steps: FlowStep[]): TaskEvent {
  const outcome = rec.outcome;
  const hasOutcome = !!outcome && !!outcome.status;
  const fields = commonTurnFields(rec, steps);
  if (rec.stop?.kind === "truncated")
    return { type: "TURN_TRUNCATED", ...fields };
  if (rec.stop?.kind === "cancelled" && !hasOutcome)
    return { type: "TURN_CANCELLED", ...fields };
  if (rec.stop?.kind === "infra" && !hasOutcome)
    return infraFields(rec, steps);
  const status = fields.outcomeStatus;
  const verdict = outcome?.verdict;
  return {
    type: "DECIDE_TURN",
    round: rec.round,
    ...(rec.tree !== undefined ? { tree: rec.tree } : {}),
    ...(rec.commit !== undefined ? { commit: rec.commit } : {}),
    refused: rec.stop?.kind === "refusal",
    ...(rec.stop?.kind === "refusal"
      ? { refusalDetails: rec.stop.details }
      : {}),
    outcomePresent: fields.outcomePresent,
    ...(status !== undefined ? { outcomeStatus: status } : {}),
    ...(verdict !== undefined ? { verdict } : {}),
    ...(outcome?.summary !== undefined ? { summary: outcome.summary } : {}),
    changeRequests: fields.changeRequests,
  };
}

function classifyResolve(rec: StepRecord, steps: FlowStep[]): TaskEvent {
  const outcome = rec.outcome;
  const hasOutcome = !!outcome && !!outcome.status;
  const fields = commonTurnFields(rec, steps);
  if (rec.stop?.kind === "truncated")
    return { type: "TURN_TRUNCATED", ...fields };
  if (rec.stop?.kind === "cancelled" && !hasOutcome)
    return { type: "TURN_CANCELLED", ...fields };
  if (rec.stop?.kind === "infra" && !hasOutcome)
    return infraFields(rec, steps);
  return {
    type: "RESOLVE_TURN",
    round: rec.round,
    ...(rec.tree !== undefined ? { tree: rec.tree } : {}),
    ...(rec.commit !== undefined ? { commit: rec.commit } : {}),
    outside: rec.outside ?? [],
    changeRequests: fields.changeRequests,
  };
}

function classifyFlowTurn(
  rec: StepRecord,
  steps: FlowStep[],
): TaskEvent {
  const outcome = rec.outcome;
  const status = outcome?.status;
  const hasOutcome = !!outcome && !!status;
  const fields = commonTurnFields(rec, steps);
  if (rec.stop?.kind === "truncated")
    return { type: "TURN_TRUNCATED", ...fields };
  if (rec.stop?.kind === "cancelled" && !hasOutcome)
    return { type: "TURN_CANCELLED", ...fields };
  if (rec.stop?.kind === "infra" && !hasOutcome)
    return infraFields(rec, steps);
  if (rec.stop?.kind === "refusal")
    return {
      type: "TURN_REFUSED",
      ...fields,
      refusalDetails: rec.stop.details,
    };
  if (status === "blocked") return { type: "TURN_BLOCKED", ...fields };
  if (status === "failed") return { type: "TURN_FAILED", ...fields };
  if (rec.cause?.kind === "containment")
    return {
      type: "TURN_CONTAINMENT",
      ...fields,
      containmentDetail: rec.cause.detail,
    };
  const qa = qaReportOf(outcome);
  const findings = outcome?.findings ?? [];
  return {
    type: "TURN_DONE",
    ...fields,
    ...(outcome?.verdict !== undefined ? { verdict: outcome.verdict } : {}),
    ...(qa?.verdict !== undefined ? { qaVerdict: qa.verdict } : {}),
    qaFindings: qa?.findings ?? [],
    hasFindings: Array.isArray(findings)
      ? findings.some((f) => f.trim().length > 0)
      : false,
  };
}

/**
 * One record in, one typed event out. The order mirrors `applyRecord` plus
 * the terminal-fact inspection `finishReduction` performs.
 */
export function recordToEvent(
  rec: StepRecord,
  flow: FlowDefinition,
): TaskEvent {
  if (!rec.endedAt) return { type: "NOOP", reason: "unfinished" };
  const steps = flowAgentSteps(flow);
  const step = rec.step;
  // Step-dispatched script records come first in applyRecord.
  if (step === "commit")
    return {
      type: "COMMIT_RECORD",
      ...(rec.tree !== undefined ? { tree: rec.tree } : {}),
    };
  if (step === "base-advance")
    return {
      type: "BASE_ADVANCE",
      ...(rec.tree !== undefined ? { tree: rec.tree } : {}),
      ...(rec.headTree !== undefined ? { headTree: rec.headTree } : {}),
    };
  if (step === "sync") {
    if (rec.ok === false && rec.cause?.kind === "base-conflict")
      return { type: "SYNC_CONFLICT", detail: rec.cause.detail };
    return { type: "NOOP", reason: "sync-not-conflict" };
  }
  if (step === "checks") return classifyChecks(rec);
  if (FREE_STEPS.has(step)) return { type: "NOOP", reason: "free-step" };
  if (step === "merge") return classifyMerge(rec);
  if (step === "resolve" && rec.actor === "script")
    return {
      type: "RESOLVE_SCRIPT",
      round: rec.round,
      ...(rec.tree !== undefined ? { tree: rec.tree } : {}),
      ...(rec.commit !== undefined ? { commit: rec.commit } : {}),
      outside: rec.outside ?? [],
    };
  // Terminal facts ride on these record steps regardless of actor.
  if (step === "park")
    return {
      type: "TERMINAL_PARK",
      causeKind: rec.cause?.kind ?? "unknown",
    };
  if (step === "cancel")
    return {
      type: "TERMINAL_CANCEL",
      ...(rec.cause?.kind !== undefined ? { causeKind: rec.cause.kind } : {}),
    };
  if (step === "finish" && rec.ok === true)
    return {
      type: "TERMINAL_FINISH",
      ...(rec.commit !== undefined ? { commit: rec.commit } : {}),
    };

  if (rec.actor === "script") {
    const stop = rec.stop;
    if (
      isTimeoutOrCrashStop(stop) &&
      !rec.outcome?.status &&
      !isRecoverySealedCrash(rec) &&
      steps.some((s) => s.id === rec.step)
    ) {
      return {
        type: "SCRIPT_CRASH",
        step: rec.step,
        stopCause: stop?.kind === "infra" ? stop.cause : "infra",
        ...(stop?.kind === "infra" && stop.details !== undefined
          ? { details: stop.details }
          : {}),
      };
    }
    return { type: "NOOP", reason: "script-failure-free" };
  }

  // Agent turns.
  if (step === "decide") return classifyDecide(rec, steps);
  if (step === "resolve") return classifyResolve(rec, steps);

  // Failure stops are handled before routeCountedTurn, so they apply even to
  // a step id outside the flow.
  const outcome = rec.outcome;
  const hasOutcome = !!outcome && !!outcome.status;
  const known = steps.some((s) => s.id === step);
  if (rec.stop?.kind === "truncated")
    return { type: "TURN_TRUNCATED", ...commonTurnFields(rec, steps) };
  if (rec.stop?.kind === "cancelled" && !hasOutcome)
    return { type: "TURN_CANCELLED", ...commonTurnFields(rec, steps) };
  if (rec.stop?.kind === "infra" && !hasOutcome)
    return infraFields(rec, steps);
  if (!known)
    return {
      type: "LAUNCH_ONLY",
      step,
      changeRequests: countsChangeRequest(rec, steps),
    };
  return classifyFlowTurn(rec, steps);
}

/** Public helper kept for tests and diagnostics. */
export function describeInfraStop(stop: StepRecord["stop"]): string {
  return infraDetail(stop);
}
