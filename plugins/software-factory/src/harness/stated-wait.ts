/**
 * The provider's stated wait before a pool or model may serve again, in
 * milliseconds. Three recorded forms matter: "Resets in 130h19m23s", a day
 * figure such as "Resets in 2d", and "retry-after-ms=38240413", the
 * millisecond figure a 429 carries. A bare Retry-After is HTTP seconds.
 * Inside a duration phrase, seconds count only when no larger unit (day,
 * hour, or minute) is stated. Undefined when the text names no positive wait.
 */
const RESET_IN = /resets?\s+in\s+(.+)$/i;
const RETRY_AFTER_MS = /retry-after-ms\s*[=:]\s*(\d+(?:\.\d+)?)/i;
const RETRY_AFTER =
  /retry-after\s*[=:]\s*(\d+(?:\.\d+)?)\s*(days?|d|hours?|h|minutes?|m|seconds?|secs?|s)?/i;
// A number/unit pair; seconds are honored only when the larger units sum to zero.
const DURATION =
  /(\d+(?:\.\d+)?)\s*(days?|hours?|minutes?|seconds?|d|h|m|s)(?![a-z])/iy;

const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const MINUTE_MS = 60_000;
const SECOND_MS = 1_000;

export function statedWaitMs(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const retryAfterMs = RETRY_AFTER_MS.exec(text);
  if (retryAfterMs) return positiveMs(Number(retryAfterMs[1]));
  const retryAfter = RETRY_AFTER.exec(text);
  if (retryAfter) {
    return positiveMs(Number(retryAfter[1]) * unitMs(retryAfter[2] ?? "s"));
  }
  const resetIn = RESET_IN.exec(text);
  return resetIn ? parseDuration(resetIn[1] ?? "") : undefined;
}

/** A duration phrase: one or more number/unit pairs, nothing else. */
function parseDuration(text: string): number | undefined {
  const duration = text.trim().replace(/[.,;!?]+$/, "");
  let index = 0;
  let total = 0;
  let seconds = 0;
  while (index < duration.length) {
    while (index < duration.length && /[\s,]/.test(duration[index] ?? "")) {
      index += 1;
    }
    if (index >= duration.length) break;
    DURATION.lastIndex = index;
    const match = DURATION.exec(duration);
    if (!match) return undefined;
    const unit = match[2] ?? "";
    const ms = Number(match[1]) * unitMs(unit);
    if (unit[0]?.toLowerCase() === "s") {
      seconds += ms;
    } else {
      total += ms;
    }
    index = DURATION.lastIndex;
  }
  return positiveMs(total > 0 ? total : seconds);
}

/** Milliseconds per unit, keyed by its first letter (d, h, m, s). */
function unitMs(unit: string): number {
  switch (unit[0]?.toLowerCase()) {
    case "d":
      return DAY_MS;
    case "h":
      return HOUR_MS;
    case "m":
      return MINUTE_MS;
    default:
      return SECOND_MS;
  }
}

function positiveMs(ms: number): number | undefined {
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}
