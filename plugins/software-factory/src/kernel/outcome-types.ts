/** The outcome's expectation, delivery source and validation options. */

import type { z } from "zod";
import type { KernelStep, Outcome } from "./types.js";

export type OutcomeExpectation = "any" | "review" | "qa" | "architect";

export interface OutcomeSource {
  outcome: Outcome;
  /** Where it came from; `file` is the prompt-named path. */
  source: "file" | "fenced";
  /** The delivered YAML itself. */
  text: string;
}

/**
 * Kernel turn steps that run outside any configured flow, mapped to the outcome
 * expectation they enforce.
 */
export const KERNEL_TURN_STEPS = {
  architect: "architect",
  digest: "any",
  front: "any",
  intent: "any",
  packprep: "any",
  plancheck: "any",
  planreturn: "any",
  planreview: "any",
  pm: "any",
  steward: "any",
  subarchitect: "architect",
  subarchitecthost: "any",
  tester: "any",
} as const satisfies Record<KernelStep, OutcomeExpectation>;

export type KernelTurnStep = keyof typeof KERNEL_TURN_STEPS;

export interface StepOutcomeContract {
  schema: z.ZodType<Outcome>;
  expectation: OutcomeExpectation;
  requireChangeSummary: boolean;
  /** Adjudicator steps only; a `changes` verdict with empty `findings` fails validation. */
  requireFindingsForChanges?: boolean;
  extraFields: readonly string[];
}

export interface ExpectationOptions {
  /** A review's or QA's last call: a change request is not accepted then. */
  lastCall?: boolean;
  /**
   * Whether the turn was asked for the standalone `upscope` answer; `false`
   * rejects the field. Absent when no turn is reachable (a standalone outcome
   * file).
   */
  standaloneUpscope?: boolean;
  /**
   * Whether the turn works a task; `false` rejects `status: upscope`, which
   * only a task can raise. Absent when no turn is reachable.
   */
  taskStep?: boolean;
  /** Completed outcomes of development implementer/reviewer steps require `changeSummary`. */
  requireChangeSummary?: boolean;
  /** Adjudicator steps only; a `changes` verdict with empty `findings` fails validation. */
  requireFindingsForChanges?: boolean;
  /**
   * Ids a `debtClosed` entry may name. Absent when no record tree is reachable
   * (a standalone outcome file): the id check cannot run then.
   */
  knownDebts?: ReadonlySet<string>;
}
