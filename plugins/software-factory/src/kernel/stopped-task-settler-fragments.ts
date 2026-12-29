/**
 * The stopped-task settler prompt's pending-signal fragments: each settler turn carries one
 * signal, so it renders only that signal's glossary line and verdict text.
 */
import type { CauseKind } from "./types.js";
import { isSyncRefusedEvidence } from "./pending-signal.js";

/**
 * Every signal key with `include/stopped-task-settler/signal/<key>` and
 * `include/stopped-task-settler/verdict/<key>` fragments: each raised signal, with the
 * two `gates` evidence shapes split.
 */
export const STOPPED_TASK_SETTLER_FRAGMENT_KEYS: readonly string[] = [
  "empty-diff",
  "change-requests-exhausted",
  "gates-task",
  "gates-merge",
  "infra",
  "conflict",
  "sync-refused",
  "no-progress",
  "overflow",
  "invalid-outcome",
  "merge-failed",
  "verdict-edit",
];

/** The pending signal's key, or "" when the turn renders no signal fragments. */
export function stoppedTaskSettlerSignalKey(
  kind: CauseKind | undefined,
  evidence: string | undefined,
): string {
  if (kind === undefined) return "";
  if (kind === "gates")
    return (evidence ?? "").startsWith("merge gates red")
      ? "gates-merge"
      : "gates-task";
  if (kind === "conflict" && isSyncRefusedEvidence(evidence))
    return "sync-refused";
  switch (kind) {
    case "empty-diff":
    case "change-requests-exhausted":
    case "infra":
    case "conflict":
    case "no-progress":
    case "overflow":
    case "invalid-outcome":
    case "merge-failed":
    case "verdict-edit":
      return kind;
    default:
      return "";
  }
}
