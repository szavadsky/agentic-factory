/**
 * Thin adapter: sibling `recordToEvent` TaskEvent -> route-table
 * `{ step, outcome }` plus the facts a rule reads.
 */
import type { TaskEvent } from "../task-statechart/classify.js";
import type { Flow, Outcome } from "./engine.js";

function turnBase(e: any): Outcome {
  return {
    step: e.step,
    outcome: "done",
    event: e.type,
    round: e.round,
    ...(e.tree !== undefined ? { tree: e.tree } : {}),
    ...(e.commit !== undefined ? { commit: e.commit } : {}),
    ...(e.base !== undefined ? { base: e.base } : {}),
    changeRequests: e.changeRequests === true,
    outcomePresent: e.outcomePresent === true,
    ...(e.outcomeStatus !== undefined ? { outcomeStatus: e.outcomeStatus } : {}),
    upscope: e.upscope === true,
    ...(e.summary !== undefined ? { summary: e.summary } : {}),
    hasSummary:
      typeof e.summary === "string" && e.summary.trim().length > 0,
    replies: e.replies ?? 0,
    ...(e.verdict !== undefined ? { verdict: e.verdict } : {}),
    ...(e.qaVerdict !== undefined ? { qaVerdict: e.qaVerdict } : {}),
    ...(Array.isArray(e.qaFindings) ? { qaFindings: e.qaFindings.length } : {}),
    ...(e.hasFindings !== undefined ? { hasFindings: e.hasFindings } : {}),
  };
}

export function adaptEvent(e: TaskEvent, flow: Flow): Outcome | null {
  switch (e.type) {
    case "NOOP":
    case "COMMIT_RECORD":
      return null;
    case "BASE_ADVANCE":
      return {
        step: "base-advance",
        outcome: "advance",
        event: e.type,
        ...(e.tree !== undefined ? { tree: e.tree } : {}),
        ...(e.headTree !== undefined ? { headTree: e.headTree } : {}),
      };
    case "SYNC_CONFLICT":
      return {
        step: "sync",
        outcome: "syncConflict",
        event: e.type,
        detail: e.detail,
      };
    case "LAUNCH_ONLY":
      return {
        step: e.step,
        outcome: "launchOnly",
        event: e.type,
        changeRequests: e.changeRequests,
      };
    case "TURN_DONE": {
      const base = turnBase(e);
      const step = flow.steps.find((s) => s.id === e.step);
      if (step?.qa) {
        const outcome =
          e.qaVerdict === "accept"
            ? "accept"
            : e.qaVerdict === "changes"
              ? "changes"
              : "invalidOutput";
        return {
          ...base,
          outcome,
          ...(outcome === "invalidOutput" ? { parkKind: "invalid-outcome" } : {}),
        };
      }
      if (step?.review || step?.adjudicate !== undefined) {
        const outcome =
          e.verdict === "approve"
            ? "approve"
            : e.verdict === "changes"
              ? "changes"
              : e.verdict === "reject"
                ? "reject"
                : "missingVerdict";
        return { ...base, outcome };
      }
      return { ...base, outcome: "done" };
    }
    case "TURN_BLOCKED":
      return { ...turnBase(e), outcome: "blocked", parkKind: "blocked" };
    case "TURN_FAILED":
      return { ...turnBase(e), outcome: "failed", parkKind: "failed" };
    case "TURN_REFUSED":
      return { ...turnBase(e), outcome: "refused", parkKind: "refused" };
    case "TURN_CONTAINMENT":
      return { ...turnBase(e), outcome: "breach" };
    case "TURN_TRUNCATED":
      return { ...turnBase(e), outcome: "truncated" };
    case "TURN_CANCELLED":
      return { ...turnBase(e), outcome: "cancelled" };
    case "TURN_INFRA": {
      const outcome = e.overflow
        ? "overflow"
        : e.crashClass
          ? e.recoverySealed
            ? "recoverySealed"
            : "crash"
          : "infra";
      return {
        step: e.step,
        outcome,
        event: e.type,
        round: e.round,
        ...(e.tree !== undefined ? { tree: e.tree } : {}),
        ...(e.commit !== undefined ? { commit: e.commit } : {}),
        changeRequests: e.changeRequests === true,
        stopCause: e.stopCause,
        ...(e.details !== undefined ? { details: e.details } : {}),
        recoverySealed: e.recoverySealed,
        crashClass: e.crashClass,
        overflow: e.overflow,
      };
    }
    case "SCRIPT_CRASH":
      return {
        step: e.step,
        outcome: "scriptCrash",
        event: e.type,
        stopCause: e.stopCause,
        ...(e.details !== undefined ? { details: e.details } : {}),
      };
    case "RESOLVE_TURN":
      return {
        step: "resolve",
        outcome: "done",
        event: e.type,
        round: e.round,
        ...(e.tree !== undefined ? { tree: e.tree } : {}),
        ...(e.commit !== undefined ? { commit: e.commit } : {}),
        outside: e.outside,
        changeRequests: e.changeRequests,
      };
    case "RESOLVE_SCRIPT":
      return {
        step: "resolve",
        outcome: "done",
        event: e.type,
        round: e.round,
        ...(e.tree !== undefined ? { tree: e.tree } : {}),
        ...(e.commit !== undefined ? { commit: e.commit } : {}),
        outside: e.outside,
      };
    case "DECIDE_TURN": {
      let outcome: string;
      let parkKind: string | undefined;
      if (e.refused) {
        outcome = "refused";
        parkKind = "refused";
      } else if (e.outcomeStatus === "blocked") {
        outcome = "blocked";
        parkKind = "blocked";
      } else if (e.outcomeStatus === "failed") {
        outcome = "failed";
        parkKind = "failed";
      } else if (!e.outcomePresent) {
        outcome = "noOutput";
      } else if (e.verdict === "approve") {
        outcome = "approve";
      } else if (e.verdict === "changes") {
        outcome = "changes";
      } else if (e.verdict === "reject") {
        outcome = "reject";
      } else {
        outcome = "invalidOutput";
        parkKind = "invalid-outcome";
      }
      return {
        step: "decide",
        outcome,
        event: e.type,
        round: e.round,
        ...(e.tree !== undefined ? { tree: e.tree } : {}),
        ...(e.commit !== undefined ? { commit: e.commit } : {}),
        changeRequests: e.changeRequests === true,
        outcomePresent: e.outcomePresent,
        ...(e.outcomeStatus !== undefined ? { outcomeStatus: e.outcomeStatus } : {}),
        ...(e.verdict !== undefined ? { verdict: e.verdict } : {}),
        ...(e.summary !== undefined ? { summary: e.summary } : {}),
        hasSummary:
          typeof e.summary === "string" && e.summary.trim().length > 0,
        ...(parkKind !== undefined ? { parkKind } : {}),
      };
    }
    case "CHECKS_GREEN":
      return {
        step: "checks",
        outcome: "green",
        event: e.type,
        ...(e.tree !== undefined ? { tree: e.tree } : {}),
      };
    case "CHECKS_RED":
      return {
        step: "checks",
        outcome: e.allInfra ? "infra" : "red",
        event: e.type,
        names: e.names,
        ...(e.detail !== undefined ? { failure: e.detail } : {}),
        allInfra: e.allInfra,
      };
    case "CHECKS_CLEANLINESS":
      return {
        step: "checks",
        outcome: "cleanliness",
        event: e.type,
        lines: e.lines,
        names: e.names,
        ...(e.detail !== undefined ? { failure: e.detail } : {}),
      };
    case "CHECKS_CRASH":
      return {
        step: "checks",
        outcome: "crash",
        event: e.type,
        stopCause: e.stopCause,
        ...(e.details !== undefined ? { details: e.details } : {}),
        recoverySealed: e.recoverySealed,
      };
    case "MERGE_OK":
      return {
        step: "merge",
        outcome: "ok",
        event: e.type,
        ...(e.commit !== undefined ? { commit: e.commit } : {}),
        ...(e.tree !== undefined ? { tree: e.tree } : {}),
      };
    case "MERGE_GATES":
      return {
        step: "merge",
        outcome: "red",
        event: e.type,
        names: e.names,
        detail: e.detail,
        ...(e.failureText !== undefined ? { failure: e.failureText } : {}),
      };
    case "MERGE_CONFLICT":
      return {
        step: "merge",
        outcome: "conflict",
        event: e.type,
        detail: e.detail,
      };
    case "MERGE_FAILED":
      return {
        step: "merge",
        outcome: "failed",
        event: e.type,
        parkKind: e.parkKind,
        detail: e.detail,
      };
    case "MERGE_INFRA":
      return { step: "merge", outcome: "infra", event: e.type };
    case "TERMINAL_PARK":
      return {
        step: "park",
        outcome: "terminal",
        event: e.type,
        causeKind: e.causeKind,
      };
    case "TERMINAL_CANCEL":
      return { step: "cancel", outcome: "terminal", event: e.type };
    case "TERMINAL_FINISH":
      return {
        step: "finish",
        outcome: "ok",
        event: e.type,
        ...(e.commit !== undefined ? { commit: e.commit } : {}),
      };
    default:
      return null;
  }
}
