/**
 * The decider prompt's pending-signal fragments: each decide turn carries one
 * signal, so it renders only that signal's glossary line and verdict text.
 */
import type { CauseKind } from "./types.js";

/**
 * Every signal key with `include/decider/signal/<key>` and
 * `include/decider/verdict/<key>` fragments: the ten raised signals, with the
 * two `gates` evidence shapes split.
 */
export const DECIDER_FRAGMENT_KEYS: readonly string[] = [
  "empty-diff",
  "change-requests-exhausted",
  "gates-task",
  "gates-merge",
  "infra",
  "conflict",
  "no-progress",
  "overflow",
  "invalid-outcome",
  "merge-failed",
  "verdict-edit",
];

/** The pending signal's key, or "" when the turn renders no signal fragments. */
export function deciderSignalKey(
  kind: CauseKind | undefined,
  evidence: string | undefined,
): string {
  if (kind === undefined) return "";
  if (kind === "gates")
    return (evidence ?? "").startsWith("merge gates red")
      ? "gates-merge"
      : "gates-task";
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
