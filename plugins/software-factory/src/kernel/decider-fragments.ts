/**
 * The decider prompt's pending-signal fragments: each decide turn carries one
 * signal, so it renders only that signal's glossary line and verdict text.
 */
import type { CauseKind } from "./types.js";

/**
 * Every signal key with `decider-signal-<key>` and `decider-verdict-<key>`
 * fragments: the nine raised signals, with the two `gates` evidence shapes
 * split.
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

/** The template `signal_fragment`/`verdict_fragment` name for a signal, or "" when it renders none. */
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

/** The glossary-line fragment for a signal key; "" renders no fragment. */
export function deciderSignalFragment(key: string): string {
  return key === "" ? "" : `decider-signal-${key}`;
}

/** The approve/changes verdict fragment for a signal key; "" renders none. */
export function deciderVerdictFragment(key: string): string {
  return key === "" ? "" : `decider-verdict-${key}`;
}
