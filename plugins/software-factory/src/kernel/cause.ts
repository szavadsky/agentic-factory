import {
  type Cause,
  type CauseKind,
  type StepRecord,
  type StoredCauseKind,
  causeSchema,
} from "./types.js";
import { isReadinessTimeout } from "../harness/fallback.js";

/** An infra stop's cause plus its scrubbed error tail: `cause: details`. */
export function infraCause(stop: { cause: string; details?: string }): string {
  return stop.details ? `${stop.cause}: ${stop.details}` : stop.cause;
}

/** One typed cause, for producers that must name their kind explicitly. */
export function makeCause(kind: CauseKind, detail: string): Cause {
  return { kind, detail };
}

/**
 * The park cause for a terminal outcome: a failed outcome whose summary
 * starts with `invalid outcome:` is an `invalid-outcome`, otherwise the
 * given status kind with the summary (or `no summary`).
 */
export function outcomeParkCause(
  status: "blocked" | "failed",
  summary: string | undefined,
): Cause {
  if (status === "failed" && summary?.startsWith("invalid outcome:")) {
    return makeCause(
      "invalid-outcome",
      summary.slice("invalid outcome:".length).trim(),
    );
  }
  return makeCause(status, summary ?? "no summary");
}

/** A stop's diagnostic text: `no stop`, `kind: cause`, or the kind alone. */
export function formatStop(stop: StepRecord["stop"]): string {
  if (!stop) return "no stop";
  return "cause" in stop ? `${stop.kind}: ${stop.cause}` : stop.kind;
}

/**
 * A crash-class stop: infra stopped by a crash or kill. Derive leaves the ones
 * launch recovery sealed out of crash-repeat strikes (`isRecoverySealedCrash`).
 */
export function isCrashStop(stop: StepRecord["stop"]): boolean {
  return (
    stop?.kind === "infra" &&
    (stop.cause === "crash" || stop.cause === "killed")
  );
}

/**
 * A crash-class stop or an infra timeout; see {@link isCrashStop}.
 * Readiness timeouts are outage free turns.
 */
export function isTimeoutOrCrashStop(stop: StepRecord["stop"]): boolean {
  if (isReadinessTimeout(stop)) return false;
  return (
    isCrashStop(stop) || (stop?.kind === "infra" && stop.cause === "timeout")
  );
}

/** Whether this record's crash was sealed by launch recovery: an `infra` stop
 * with cause `crash` and `rec.orphan?.closedBy === "recovery"`.
 */
export function isRecoverySealedCrash(rec: StepRecord): boolean {
  const stop = rec.stop;
  return (
    stop !== undefined &&
    stop.kind === "infra" &&
    stop.cause === "crash" &&
    rec.orphan?.closedBy === "recovery"
  );
}

/** Whether an ended record is a real turn, not a crash launch recovery sealed. */
export function isCountedRecord(rec: StepRecord): boolean {
  return rec.endedAt !== undefined && !isRecoverySealedCrash(rec);
}

/** A stop's diagnostic text with its provider detail: `kind: cause (details)`. */
export function stopDetail(stop: StepRecord["stop"]): string {
  if (!stop) return "no recorded stop";
  if (stop.kind === "infra") {
    return `infra: ${stop.cause}${stop.details ? ` (${stop.details})` : ""}`;
  }
  if (stop.kind === "refusal") {
    return `refusal${stop.details ? `: ${stop.details}` : ""}`;
  }
  if (stop.kind === "truncated") return `truncated: ${stop.cause}`;
  return stop.kind;
}

/**
 * The one rendering of a cause: `<kind>: <detail>`, with an empty detail
 * omitted. `note`, `unknown`, `boundary` and `error` carry no category of
 * their own, so their detail stands alone.
 */
export function formatCause(cause: Cause): string {
  if (
    cause.kind === "note" ||
    cause.kind === "unknown" ||
    cause.kind === "boundary" ||
    cause.kind === "error"
  ) {
    return cause.detail || cause.kind;
  }
  return cause.detail ? `${cause.kind}: ${cause.detail}` : cause.kind;
}

interface LegacyPrefix {
  prefix: string;
  kind: StoredCauseKind;
}

/** String prefixes records written before typed causes carry, longest first. */
const LEGACY_PREFIXES: readonly LegacyPrefix[] = [
  { prefix: "worktree setup failed:", kind: "setup" },
  { prefix: "merge commit failed:", kind: "merge-failed" },
  { prefix: "kept-land failed:", kind: "merge-failed" },
  { prefix: "integration moved:", kind: "integration-moved" },
  { prefix: "review rejected:", kind: "review-rejected" },
  { prefix: "invalid outcome:", kind: "invalid-outcome" },
  { prefix: "base-conflict:", kind: "base-conflict" },
  { prefix: "merge failed:", kind: "merge-failed" },
  { prefix: "outside-change:", kind: "outside-change" },
  { prefix: "unanswered steer", kind: "steer" },
  { prefix: "containment:", kind: "containment" },
  { prefix: "empty-diff:", kind: "empty-diff" },
  { prefix: "no-progress:", kind: "no-progress" },
  { prefix: "infra-repeat:", kind: "infra-repeat" },
  { prefix: "conflict:", kind: "conflict" },
  { prefix: "blocked:", kind: "blocked" },
  { prefix: "upscope:", kind: "upscope" },
  { prefix: "refused:", kind: "refused" },
  { prefix: "budget:", kind: "budget" },
  { prefix: "steer:", kind: "steer" },
  { prefix: "infra:", kind: "infra" },
  { prefix: "stuck:", kind: "stuck" },
  { prefix: "held:", kind: "held" },
  { prefix: "gates:", kind: "gates" },
  { prefix: "failed:", kind: "failed" },
];

/**
 * Legacy causes whose whole text is the cause, with no `kind: detail` shape.
 * Each rule keeps the text as the detail so rendering never loses it.
 */
const LEGACY_TEXT: readonly { pattern: RegExp; kind: StoredCauseKind }[] = [
  { pattern: /^task file\s/i, kind: "quarantine" },
  {
    pattern: /^(?:removed from the plan|superseded by|skipped)\b/i,
    kind: "note",
  },
  {
    pattern: /^(?:auto-merged|recovered merge|approved\b.*\blanded as)\b/i,
    kind: "note",
  },
  { pattern: /^the integration head was already merged\b/i, kind: "note" },
  { pattern: /^branch\s".+"\sdoes not exist\b/i, kind: "setup" },
  {
    pattern: /^merge (?:produced no commit|still in progress)\b/i,
    kind: "merge-failed",
  },
  { pattern: /^steward made no merge commit\b/i, kind: "merge-failed" },
  {
    pattern: /^(?:harness\b.*\bcannot resume|trivial task\b)/i,
    kind: "resume",
  },
];

/** `[review ]round limit reached[:] <verdict facts>`. */
const ROUND_LIMIT = /^(?:review\s+)?round limit reached\b[:\s]*(.*)$/i;
/** `overflow`, `overflow: <facts>`, and the park text `overflow in <step>`. */
const OVERFLOW = /^overflow\b[:\s]*(.*)$/i;

/** The detail a `kind: detail` text carries, without the separator. */
function detailAfter(text: string, prefix: string): string {
  return text
    .slice(prefix.length)
    .replace(/^[:;,\s]+/, "")
    .trim();
}

/** A stored object: typed causes pass through; malformed history stays readable. */
function objectCause(raw: object): Cause {
  const parsed = causeSchema.safeParse(raw);
  return parsed.success
    ? parsed.data
    : { kind: "unknown", detail: JSON.stringify(raw) };
}

/** A stored text: one of the fixed legacy shapes, else `unknown`. */
function textCause(text: string): Cause {
  const round = ROUND_LIMIT.exec(text);
  if (round) {
    return {
      kind: "change-requests-exhausted",
      detail: (round[1] ?? "").replace(/^[:;,\s]+/, ""),
    };
  }
  if (OVERFLOW.test(text)) {
    return { kind: "overflow", detail: detailAfter(text, "overflow") };
  }
  const lower = text.toLowerCase();
  const prefixed = LEGACY_PREFIXES.find((rule) =>
    lower.startsWith(rule.prefix),
  );
  if (prefixed)
    return { kind: prefixed.kind, detail: detailAfter(text, prefixed.prefix) };
  const matched = LEGACY_TEXT.find((rule) => rule.pattern.test(text));
  return matched
    ? { kind: matched.kind, detail: text }
    : { kind: "unknown", detail: text };
}

/**
 * Reads one stored cause, typed or legacy. This is the single place old
 * records' message prefixes become a kind: every other kernel reader switches
 * on `kind`. An unrecognized text stays readable as `unknown`; a malformed
 * object is `unknown` too, because a record is history the kernel may not
 * reject and its text must survive.
 */
export function readCause(raw: unknown): Cause | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "object") return objectCause(raw);
  if (typeof raw !== "string") return { kind: "unknown", detail: String(raw) };
  const text = raw.trim();
  return text === "" ? undefined : textCause(text);
}

/**
 * The one predicate every upscope reader (merge remainder, escalation pack)
 * shares; a legacy park record or `ending.upscope` field counts.
 */
export function upscopeRaised(rec: StepRecord): boolean {
  return (
    rec.cause?.kind === "upscope" ||
    (rec.outcome?.ending?.ending === "integrate" &&
      rec.outcome.ending.upscope !== undefined)
  );
}
