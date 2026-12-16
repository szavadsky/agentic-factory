import {
  exitDetails,
  MAX_DETAILS_CHARS,
  stopDetails,
  withDetails,
} from "../details.js";
import { probeTimeoutDetails } from "../silence-probe.js";
import { isTransportFailure } from "../transport.js";
import type { Stop, StopRemedy } from "../types.js";
import { reportsUsage } from "../usage.js";
import type {
  OmpPromptError,
  OmpTurnFailure,
  OmpTurnOutcomeInput,
} from "./types.js";

export type {
  OmpPromptError,
  OmpPromptResult,
  OmpTurnFailure,
  OmpTurnOutcomeInput,
} from "./types.js";

const AUTH =
  /unauthori[sz]ed|forbidden|invalid api key|no api key|missing api key|credential|model .*not found|no-route|model unavailable/i;
const OVERFLOW =
  /context (length|window)|maximum context|too many tokens|token limit|prompt is too long|overflow/i;
const REFUSAL = /refus|safety|content policy|blocked by|declined/i;
// A word, not the `ECONNABORTED` substring; transport codes are matched above.
const ABORTED = /\babort(?:ed)?\b|interrupted by user/i;
const TIMEOUT = /timed out|timeout|deadline exceeded/i;
const QUOTA =
  /free[- ]?limit|free usage limit|quota|usage limit|insufficient|billing|exceeded your/i;
const RATE =
  /rate[\s_-]?limit|too many requests|overloaded|service unavailable|bad gateway/i;
// omp's lease bridge expires pre-ready while the session file stays intact.
export const SESSION_LEASE_TIMED_OUT = /Session lease \w+ timed out/;
/**
 * Maps a provider error to the kernel's infra/task-side stop vocabulary.
 * HTTP 429 and free-tier limits are quota (LOG D8), even when the message also
 * says "rate limit"; overflow outranks quota, and the policy retries quota and
 * rate alike.
 */
export function classifyOmpError(error: OmpPromptError | undefined): Stop {
  const text = [error?.message, error?.code].filter(Boolean).join(" ");
  const status = error?.httpStatus;

  if (status === 401 || status === 403 || AUTH.test(text)) {
    return withDetails({ kind: "infra", cause: "auth" }, text);
  }
  if (OVERFLOW.test(text)) {
    return withDetails({ kind: "infra", cause: "overflow" }, text);
  }
  if (status === 429 || QUOTA.test(text)) {
    return withDetails({ kind: "infra", cause: "quota" }, text);
  }
  // A transport loss or the provider's own retryable flag is transient: the
  // retry policy backs off and fails over, never fails the task. It precedes
  // the refusal/abort words because `ECONNREFUSED` and an aborted socket carry
  // those words without being either.
  if (isTransportFailure(text) || error?.retryable === true) {
    return withDetails({ kind: "infra", cause: "network" }, text);
  }
  if (REFUSAL.test(text)) {
    return withDetails({ kind: "refusal" }, error?.message ?? text);
  }
  if (ABORTED.test(text)) {
    return { kind: "cancelled" };
  }
  if (status === 408 || status === 504 || TIMEOUT.test(text)) {
    return withDetails({ kind: "infra", cause: "timeout" }, text);
  }
  if (RATE.test(text) || (status !== undefined && status >= 500)) {
    return withDetails({ kind: "infra", cause: "rate" }, text);
  }
  return withDetails({ kind: "infra", cause: "crash" }, text);
}

/** Assistant `stopReason` values that override a "completed" prompt result. */
export function classifyOmpStopReason(
  stopReason: string | undefined,
): Stop | undefined {
  switch (stopReason) {
    case "max_tokens":
    case "max-tokens":
    case "length":
      return { kind: "truncated", cause: "max-tokens" };
    case "turn_limit":
    case "turn-limit":
    case "max_turns":
      return { kind: "truncated", cause: "turn-limit" };
    case "aborted":
      return { kind: "cancelled" };
    case "refusal":
      return { kind: "refusal" };
    case "error":
      return { kind: "infra", cause: "crash" };
    default:
      return undefined;
  }
}

/** omp exiting before the RPC ready frame: bad model/credential, a lost socket, or a launch crash. */
export function classifyOmpLaunchFailure(stderr: string): Stop {
  const lease = stderr.match(SESSION_LEASE_TIMED_OUT)?.[0];
  if (lease) {
    const details = stopDetails(stderr);
    if (details?.includes(lease)) {
      return { kind: "infra", cause: "crash", details };
    }
    const budget = MAX_DETAILS_CHARS - lease.length - 1;
    const tail = budget > 0 ? stopDetails(stderr, budget) : "";
    return {
      kind: "infra",
      cause: "crash",
      details: tail ? `${lease} ${tail}` : lease,
    };
  }
  if (AUTH.test(stderr) || /no api key|not authenticated|login/i.test(stderr)) {
    return { kind: "infra", cause: "auth", details: stopDetails(stderr) };
  }
  if (isTransportFailure(stderr)) {
    return { kind: "infra", cause: "network", details: stopDetails(stderr) };
  }
  return { kind: "infra", cause: "crash", details: stopDetails(stderr) };
}

/** A completed prompt: its stop reason, a zero-usage glitch, or done. */
function classifyCompleted(input: OmpTurnOutcomeInput): Stop {
  const stop = classifyOmpStopReason(input.lastStopReason);
  if (stop) return stop;
  if (input.usage && !reportsUsage(input.usage) && !input.text) {
    return withDetails(
      { kind: "infra", cause: "glitch" },
      "zero-usage, no-output",
    );
  }
  return { kind: "done" };
}

/**
 * Fatal omp errors that name their own cause in stderr or omp's process log.
 * A match turns an unexplained `crash` into a named one; `remedy` tells the
 * relaunch what the task must do differently when the failure is avoidable.
 */
const FATAL_SIGNATURES: ReadonlyArray<{
  pattern: RegExp;
  label: string;
  remedy?: StopRemedy;
}> = [
  {
    // omp spools RPC output the reader has not taken and exits 1 at its cap;
    // a streaming background job in a `wait` is the usual producer.
    pattern: /RPC output spool limit/i,
    label: "omp RPC output spool limit exceeded",
    remedy: "redirect-output",
  },
];

/**
 * A process failure: its launch cause plus the exit facts when it named none,
 * then omp's own log. A fatal error omp logs but never writes to stderr is
 * named here, or kept as evidence, so the record explains the crash.
 */
function classifyFailure(failure: OmpTurnFailure): Stop {
  const stop = classifyOmpLaunchFailure(failure.stderr ?? "");
  if (stop.kind !== "infra") return stop;
  const exit = exitDetails(failure.code ?? null, failure.signal ?? null);
  const log = failure.log;
  if (!log) {
    return !stop.details && exit ? { ...stop, details: exit } : stop;
  }
  const evidence = [failure.stderr ?? "", ...log.errors].join("\n");
  const known =
    stop.cause === "crash"
      ? FATAL_SIGNATURES.find((signature) => signature.pattern.test(evidence))
      : undefined;
  const head = [known?.label, stop.details ?? exit].filter(Boolean).join("; ");
  const prefix = `omp log ${log.path}: `;
  const budget = MAX_DETAILS_CHARS - head.length - prefix.length - 2;
  const errors = budget > 0 ? stopDetails(log.errors.join(" | "), budget) : "";
  const details = stopDetails(
    budget > 0 ? `${head}; ${prefix}${errors ?? ""}` : head,
  );
  return {
    ...stop,
    details,
    ...(known?.remedy ? { remedy: known.remedy } : {}),
  };
}

/** Un-tiered details for an RPC wait timeout: the wait and bound, never a tier. */
function rpcTimeoutDetails(failure: OmpTurnFailure): string {
  if (failure.timeoutLabel !== undefined && failure.timeoutMs !== undefined)
    return `omp RPC timeout waiting for ${failure.timeoutLabel} (${failure.timeoutMs}ms)`;
  if (failure.timeoutLabel !== undefined)
    return `omp RPC timeout waiting for ${failure.timeoutLabel}`;
  return "omp RPC timeout";
}

/** Final stop for one omp RPC process, from the frames the adapter collected. */
export function classifyOmpTurn(input: OmpTurnOutcomeInput): Stop {
  if (input.abortReason) {
    return {
      kind: "infra",
      cause: "timeout",
      details: probeTimeoutDetails(
        input.abortReason,
        input.timeoutMs ?? 0,
        input.probeNote,
      ),
    };
  }
  if (input.failure?.timedOut) {
    return {
      kind: "infra",
      cause: "timeout",
      details: rpcTimeoutDetails(input.failure),
    };
  }
  if (input.failure?.protocol) {
    return withDetails(
      { kind: "infra", cause: "protocol" },
      input.failure.protocol,
    );
  }
  if (input.promptResult?.status === "error") {
    return classifyOmpError(input.promptResult.error);
  }
  if (input.promptResult?.status === "aborted") return { kind: "cancelled" };
  if (input.promptResult?.status === "completed") {
    return classifyCompleted(input);
  }
  if (
    input.failure?.signal === "SIGTERM" ||
    input.failure?.signal === "SIGINT"
  ) {
    return { kind: "cancelled" };
  }
  if (input.failure) return classifyFailure(input.failure);
  return withDetails(
    { kind: "infra", cause: "crash" },
    "no prompt_result and no failure captured",
  );
}
