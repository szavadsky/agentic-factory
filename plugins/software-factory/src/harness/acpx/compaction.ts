/**
 * Whether a `/compact` prompt really compacted the session. A finished prompt
 * proves nothing: agents answer `end_turn` to "nothing to compact" and to a
 * summary larger than what it replaced.
 */

import { scrubSecrets } from "../details.js";
import type { AcpxCommandResult } from "./types.js";
import type {
  CompactionVerdict,
  CompactionVerdictPatterns,
} from "./compaction-types.js";

const MAX_REASON_CHARS = 300;

/** The agent's reply, or its error text when it answered with an error. */
function replyText(result: AcpxCommandResult): string {
  const error = result.summary.errors.at(-1);
  if (!error) return scrubSecrets(result.summary.text.trim());
  return scrubSecrets(
    [error.message, error.data?.details]
      .filter((part): part is string => typeof part === "string" && part !== "")
      .join(" "),
  );
}

/** An end from outside decides whatever the agent had said by then. */
function cutShort(result: AcpxCommandResult): string | undefined {
  if (result.aborted) return "aborted";
  return result.timedOut ? "timed out" : undefined;
}

function processFailure(result: AcpxCommandResult): string | undefined {
  if (result.summary.errors.length > 0)
    return replyText(result) || "unknown ACP error";
  if (result.code !== 0) {
    const stderr = scrubSecrets(result.stderr).trim().slice(-MAX_REASON_CHARS);
    return `exited ${result.code ?? "without a code"}${stderr ? `: ${stderr}` : ""}`;
  }
  const { stopReason } = result.summary;
  return stopReason === "end_turn"
    ? undefined
    : `stopped at "${stopReason ?? "no stop reason"}"`;
}

function tokenGroup(
  match: RegExpExecArray,
  name: "before" | "after",
): number | undefined {
  const value = match.groups?.[name]?.replace(/[,_\s]/g, "");
  return value ? Number(value) : undefined;
}

/** The harness's own words, read with its configured patterns. */
function wordedVerdict(
  text: string,
  patterns: CompactionVerdictPatterns,
): CompactionVerdict | undefined {
  const match = (source: string | undefined): RegExpExecArray | null =>
    source === undefined ? null : new RegExp(source, "m").exec(text);
  if (match(patterns.noop)) return { kind: "noop" };
  const done = match(patterns.done);
  if (done) {
    const before = tokenGroup(done, "before");
    const after = tokenGroup(done, "after");
    return before !== undefined && after !== undefined && after >= before
      ? {
          kind: "failed",
          reason: `context did not shrink (${before} -> ${after} tokens)`,
        }
      : { kind: "compacted" };
  }
  return match(patterns.failed)
    ? { kind: "failed", reason: text.slice(0, MAX_REASON_CHARS) }
    : undefined;
}

/**
 * The strongest evidence decides: an outside end, the ACP compaction event, the
 * harness's "nothing to compact", a failed process or prompt, then the harness's
 * own words. Without any of them only a harness configured as silent may have
 * compacted.
 */
export function compactionVerdict(
  result: AcpxCommandResult,
  patterns: CompactionVerdictPatterns = {},
): CompactionVerdict {
  const text = replyText(result);
  const cut = cutShort(result);
  if (cut !== undefined) return { kind: "failed", reason: cut };
  const event = result.summary.compaction;
  const worded = wordedVerdict(text, patterns);
  if (event === undefined && worded?.kind === "noop") return worded;
  const failure = processFailure(result);
  if (failure !== undefined) return { kind: "failed", reason: failure };
  if (event === "completed") return { kind: "compacted" };
  if (event !== undefined)
    return { kind: "failed", reason: `agent reported compaction ${event}` };
  if (worded) return worded;
  if (patterns.silent) return { kind: "silent" };
  return {
    kind: "failed",
    reason: `no evidence of a compaction in the reply: ${text.slice(0, MAX_REASON_CHARS) || "(empty)"}`,
  };
}
