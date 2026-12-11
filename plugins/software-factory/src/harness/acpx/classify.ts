import {
  exitWithDetails,
  MAX_DETAILS_CHARS,
  lastNonBannerLine,
  scrubSecrets,
  withDetails,
} from "../details.js";
import { isTransportFailure } from "../transport.js";
import { probeTimeoutDetails } from "../silence-probe.js";
import type { KillEvidence, Stop } from "../types.js";
import { processTraceDetails } from "./turn/processes.js";
import type {
  AcpxError,
  AcpxProcessTrace,
  AcpxTurnClassificationInput,
  AcpxTurnSummary,
} from "./types.js";

export type { AcpxTurnClassificationInput } from "./types.js";

const OVERFLOW =
  /context (length|window)|maximum context|too many tokens|token limit|prompt is too long|overflow/i;

// Only an outright quota statement latches a pool, so a reply that merely
// mentions billing or an HTTP status does not.
const ZERO_USAGE_QUOTA =
  /free[- ]?(?:usage )?limit|usage limit|quota (?:exceeded|reached|exhausted)|insufficient (?:balance|quota|credits?)|billing (?:hard )?limit|out of credits|credit balance/i;

function errorText(error: AcpxError): string {
  const data = error.data ?? {};
  return [
    error.code,
    error.message,
    data.details,
    data.acpxCode,
    data.detailCode,
    data.errorName,
    data.service,
  ]
    .filter((part) => part !== undefined && part !== null && part !== "")
    .join(" ");
}

export function isNoSessionError(error: AcpxError): boolean {
  return (
    error.data?.acpxCode === "NO_SESSION" ||
    error.code === -32002 ||
    /no acpx session found/i.test(errorText(error))
  );
}

/** Matches known infrastructure error patterns in harness or agent text. */
export function classifyErrorText(
  text: string,
  preferredDetails?: string,
): Stop | undefined {
  // Overflow outranks quota and rate.
  if (OVERFLOW.test(text)) {
    return withDetails({ kind: "infra", cause: "overflow" }, text);
  }
  if (
    /quota|insufficient balance|billing|usage limit|exceeded your/i.test(
      text,
    ) ||
    /\b(402|429)\b/.test(text)
  ) {
    return withDetails({ kind: "infra", cause: "quota" }, text);
  }
  if (
    /did not advertise that model|cannot apply --model|unknown model|model .*not found|model .*not available|no-route/i.test(
      text,
    ) ||
    /\b(401|403)\b/.test(text) ||
    /unauthori[sz]ed|forbidden|invalid api key|no api key|credential/i.test(
      text,
    )
  ) {
    return withDetails({ kind: "infra", cause: "auth" }, text);
  }
  if (
    /rate[\s_-]?limit|too many requests|overloaded|service unavailable|bad gateway|\b(502|503)\b/i.test(
      text,
    )
  ) {
    return withDetails({ kind: "infra", cause: "rate" }, text);
  }

  // Transport loss precedes refusal/abort: `ECONNREFUSED` and an aborted
  // socket carry those words without being a model refusal or a user cancel.
  if (isTransportFailure(text)) {
    return withDetails({ kind: "infra", cause: "network" }, text);
  }
  if (/refus|safety|content policy|declined/i.test(text)) {
    return withDetails({ kind: "refusal" }, preferredDetails ?? text);
  }
  if (/abort|cancel|interrupted/i.test(text)) {
    return { kind: "cancelled" };
  }
  if (/timed out|timeout|deadline/i.test(text)) {
    return withDetails({ kind: "infra", cause: "timeout" }, text);
  }
  return undefined;
}

function classifyAcpxErrorBase(error: AcpxError): Stop {
  const text = errorText(error);

  if (isNoSessionError(error)) {
    return withDetails(
      { kind: "infra", cause: "crash" },
      error.message ?? text,
    );
  }
  if (error.data?.errorName === "provider.quota") {
    return withDetails({ kind: "infra", cause: "quota" }, text);
  }
  const byText = classifyErrorText(text, error.message ?? text);
  if (byText) return byText;
  return withDetails({ kind: "infra", cause: "crash" }, text);
}

/**
 * A completed prompt (end_turn) whose usage was measured as zero did no model work.
 * The cause is derived from the agent text and adapter error metadata through the
 * existing error classifier. With no text or unclassified text/adapter errors,
 * defaults to rate with details naming the text or the zero-usage completion.
 */
export function classifyZeroUsageTurn(summary: AcpxTurnSummary): Stop {
  const text = summary.text.trim();
  if (text) {
    if (OVERFLOW.test(text)) {
      return withDetails({ kind: "infra", cause: "overflow" }, text);
    }
    if (ZERO_USAGE_QUOTA.test(text)) {
      return withDetails({ kind: "infra", cause: "quota" }, text);
    }
    const fromText = classifyErrorText(text);
    if (
      fromText &&
      !(fromText.kind === "infra" && fromText.cause === "quota")
    ) {
      return fromText;
    }
  }
  if (summary.adapterError) {
    const fromAdapter = classifyAcpxError(summary.adapterError);
    if (fromAdapter.kind === "infra" && fromAdapter.cause !== "crash") {
      return fromAdapter;
    }
    if (fromAdapter.kind !== "infra") {
      return fromAdapter;
    }
  }
  return withDetails(
    { kind: "infra", cause: "rate" },
    text || "completed prompt with zero measured usage",
  );
}

/**
 * acpx error classes from probe §8. A rejected model is a harness/auth problem,
 * provider quota is infrastructure, and anything else keeps its scrubbed text.
 * A crash also names the process exit facts, which no error frame carries.
 */
export function classifyAcpxError(
  error: AcpxError,
  exit?: { code: number | null; signal: string | null },
): Stop {
  const stop = classifyAcpxErrorBase(error);
  if (!exit || stop.kind !== "infra" || stop.cause !== "crash") return stop;
  const details = exitWithDetails(exit.code, exit.signal, errorText(error));
  return details ? { ...stop, details } : stop;
}

/**
 * The stop a parsed prompt result names. A result is the turn's outcome even
 * when acpx exits nonzero afterwards, after the result frame reached stdout.
 * An unrecognised reason leaves the caller to the exit facts.
 */
function stopForStopReason(reason: string | undefined): Stop | undefined {
  if (reason === "cancelled") return { kind: "cancelled" };
  if (reason === "refusal") return { kind: "refusal" };
  if (
    reason === "max_tokens" ||
    reason === "max-tokens" ||
    reason === "length"
  ) {
    return { kind: "truncated", cause: "max-tokens" };
  }
  if (reason === "max_turns" || reason === "turn-limit") {
    return { kind: "truncated", cause: "turn-limit" };
  }
  if (reason === "end_turn") return { kind: "done" };
  return undefined;
}

/** The shell's status for a process ended by SIGINT, when no signal reaches us. */
const SIGINT_EXIT_CODE = 130;

/** Longest scrubbed stderr tail kept as kill evidence. */
const MAX_KILL_STDERR_CHARS = 2_000;

/**
 * Exit 130 with no signal and no result: SIGINT hit the child (or a wrapper
 * that reports it so). No timeout tier and no AbortSignal fired, or an earlier
 * branch would have decided, so the origin is external. Whatever the exit
 * status cannot tell is named missing, never left silently empty.
 */
function killedStop(input: AcpxTurnClassificationInput): Stop {
  const stderrTail = scrubSecrets(input.stderr ?? "")
    .trim()
    .slice(-MAX_KILL_STDERR_CHARS);
  const transcriptTail = input.transcriptTail ?? [];
  const missing = [
    "signal name: exit status 130 arrived without a signal",
    "sender: the child exit status does not name the process that sent SIGINT",
  ];
  if (!stderrTail) missing.push("stderr: the child wrote nothing");
  if (transcriptTail.length === 0) {
    missing.push("transcript: the child wrote no stdout lines");
  }
  const evidence: KillEvidence = {
    stderrTail,
    transcriptTail,
    provenance: {
      origin: "external",
      timeoutTier: "none",
      abortSignal: "not-fired",
      missing,
    },
  };
  // The provenance rides last: truncation keeps the tail end, so a long stderr line yields to it while the exit facts stay outside the cut.
  const provenance = `killed externally: no timeout tier or abort signal fired; unobtainable: ${missing.map((m) => m.split(":")[0]).join(", ")}`;
  const tail = lastNonBannerLine(input.stderr);
  return {
    kind: "infra",
    cause: "killed",
    details:
      exitWithDetails(
        input.code,
        input.signal,
        tail ? `${tail}; ${provenance}` : provenance,
      ) ?? provenance,
    evidence,
  };
}

/**
 * A wall timeout or an ACP error frame means any result already on stdout is
 * untrustworthy, so those decide first. Otherwise the prompt result decides,
 * and only a turn with no recognised result is judged from the exit facts.
 * SIGTERM/SIGINT with no result is the caller's cancellation.
 */
function classifyAcpxTurnBase(input: AcpxTurnClassificationInput): Stop {
  if (input.timedOut) {
    return {
      kind: "infra",
      cause: "timeout",
      details: probeTimeoutDetails(
        input.timeoutTier ?? "abort",
        input.timeoutMs ?? 0,
        input.probeNote,
      ),
    };
  }

  const error = input.summary.errors.at(-1);
  if (error) {
    return classifyAcpxError(error, {
      code: input.code,
      signal: input.signal,
    });
  }

  const byResult = stopForStopReason(input.summary.stopReason);
  if (byResult) return byResult;

  if (input.code === SIGINT_EXIT_CODE && input.signal === null) {
    return killedStop(input);
  }
  if (input.code !== 0) {
    if (input.signal === "SIGTERM" || input.signal === "SIGINT") {
      return { kind: "cancelled" };
    }
    const details = exitWithDetails(
      input.code,
      input.signal,
      lastNonBannerLine(input.stderr),
    );
    return details
      ? { kind: "infra", cause: "crash", details }
      : { kind: "infra", cause: "crash" };
  }

  const details = exitWithDetails(
    input.code,
    input.signal,
    "acpx exited without a session/prompt result",
  );
  return details
    ? { kind: "infra", cause: "crash", details }
    : { kind: "infra", cause: "crash" };
}

/** The turn's stop; a crash also carries the sampled process line naming whose exit came first. */
export function classifyAcpxTurn(input: AcpxTurnClassificationInput): Stop {
  return withProcessTrace(classifyAcpxTurnBase(input), input.attribution);
}

function withProcessTrace(
  stop: Stop,
  trace: AcpxProcessTrace | undefined,
): Stop {
  if (!trace || stop.kind !== "infra" || stop.cause !== "crash") return stop;
  const text = processTraceDetails(trace);
  if (!text) return stop;
  if (!stop.details) return { ...stop, details: text };
  const merged = `${stop.details}; ${text}`;
  if (merged.length <= MAX_DETAILS_CHARS) return { ...stop, details: merged };
  return { ...stop, details: cappedDetails(stop.details, text) };
}

/** Keeps the exit facts and the process line; the stderr/ACP text between them yields. */
function cappedDetails(details: string, text: string): string {
  const exit = /^exit [^:]+: /.exec(details)?.[0] ?? "";
  const room = MAX_DETAILS_CHARS - exit.length - text.length - 3;
  if (room < 1) return `${exit}…${text}`.slice(-MAX_DETAILS_CHARS);
  const middle = details.slice(exit.length);
  return `${exit}…${middle.slice(-room)}; ${text}`;
}
