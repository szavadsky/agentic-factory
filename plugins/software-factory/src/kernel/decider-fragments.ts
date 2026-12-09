/**
 * The decider prompt's pending-signal fragments: each decide turn carries one
 * signal, so it renders only that signal's glossary line and verdict text.
 */
import type { CauseKind } from "./types.js";

/**
 * Every signal key with `include/decider/signal/<key>` and
 * `include/decider/verdict/<key>` fragments: the nine raised signals, with the
 * two `gates` evidence shapes split.
 */
export const DECIDER_FRAGMENT_KEYS: readonly string[] = [
  "empty-diff",
  "round-limit",
  "change-requests-exhausted",
  "gates-task",
  "gates-merge",
  "infra-repeat",
  "conflict",
  "no-progress",
  "overflow",
  "invalid-outcome",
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
    case "round-limit":
    case "change-requests-exhausted":
    case "infra-repeat":
    case "conflict":
    case "no-progress":
    case "overflow":
    case "invalid-outcome":
      return kind;
    default:
      return "";
  }
}
