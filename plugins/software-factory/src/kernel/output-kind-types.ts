/** Public shapes for task-leg output kinds and their routing decisions. */

import type { z } from "zod";
import type { QaReport } from "./qa-types.js";
import type {
  Cause,
  Concern,
  LaunchKind,
  Outcome,
  ReviewVerdict,
  TaskKind,
} from "./types.js";

/** The only things a task output can tell the flow. */
export type Decision =
  | { kind: "pass"; minorFollowUp?: boolean }
  | { kind: "changes"; reject?: boolean }
  | {
      kind: "end";
      why: "already-done" | "moot" | "blocked" | "do-not-integrate" | "failed";
    };

/** What the kernel knows about the turn whose delivery it checks. */
export interface TurnFacts {
  /** A review's or QA's last call: a change request is not accepted then. */
  lastCall?: boolean;
  /** Task kind, for development-only fields such as `changeSummary`. */
  taskKind?: TaskKind;
  /**
   * Ids a `debtClosed` entry may name. Absent when no record tree is reachable
   * (a standalone outcome file): the id check cannot run then.
   */
  knownDebts?: ReadonlySet<string>;
}

export const OUTPUT_KIND_NAMES = [
  "implement",
  "review",
  "settler",
  "adjudication",
  "qa",
  "general",
] as const;

export type OutputKindName = (typeof OUTPUT_KIND_NAMES)[number];

/** One output kind's schema, delivery check, and routing decision. */
export interface OutputKind {
  readonly name: OutputKindName;
  readonly schema: z.ZodType<Outcome>;
  /** What the step delivers in prose: outcome, verdict, or QA verdict. */
  readonly deliverable: string;
  readonly gate?: "verdict" | "qa";
  readonly offersDismiss: boolean;
  readonly requiresFindingsForChanges: boolean;
  readonly summarizesChanges: boolean;
  readonly review: boolean;
  readonly qa: boolean;
  readonly adjudicates: boolean;
  /** The label signal evidence uses for this output. */
  readonly label: string;

  /** What is wrong with a delivery: what a reminder quotes. */
  check(raw: unknown, turn?: TurnFacts): string[];
  /** The routing decision; undefined when the outcome carries no answer. */
  decide(output: Outcome | undefined): Decision | undefined;
  /**
   * The contract breach a completed answer cannot decide, in signal evidence
   * words; undefined when the answer routes cleanly.
   */
  signalEvidence(
    output: Outcome | undefined,
    turn?: TurnFacts,
  ): string | undefined;

  /** Whether the outcome carries an answer at all (ending or legacy status). */
  hasAnswer(output: Outcome | undefined): boolean;
  /** Whether the outcome completed normally (`integrate` / legacy `done`). */
  isCompleted(output: Outcome | undefined): boolean;
  /** Whether the outcome is a stopping/blocked task ending. */
  isFailedOrBlocked(output: Outcome | undefined): boolean;
  /** The upscope remainder on an integrate outcome. */
  upscope(output: Outcome | undefined): string | undefined;
  verdictOf(output: Outcome | undefined): ReviewVerdict | undefined;
  qaReport(output: Outcome | undefined): QaReport | undefined;
  hasFindings(output: Outcome | undefined): boolean;
  findingsOf(output: Outcome | undefined): readonly string[];
  replyCount(output: Outcome | undefined): number;
  repliesOf(output: Outcome | undefined): NonNullable<Outcome["replies"]>;
  requestsChanges(output: Outcome | undefined): boolean;
  launchKind(output: Outcome | undefined): LaunchKind | undefined;
  /** The park/finish cause for an end decision; undefined for pass/changes. */
  endCause(output: Outcome | undefined): Cause | undefined;
  /** The concern a stopping ending raises; undefined for pass/changes/already-done. */
  endConcern(
    slug: string,
    output: Outcome | undefined,
    evidence?: string,
  ): Concern | undefined;
}
