/** The outcome's expectation, delivery source and validation options. */

import type { z } from "zod";
import type { OutputKindName } from "./output-kind.js";
import type { KernelStep, Outcome, TaskKind } from "./types.js";

export type OutcomeExpectation = "any" | "architect";

export interface OutcomeSource {
  outcome: Outcome;
  /** Where it came from; `file` is the prompt-named path. */
  source: "file" | "fenced";
  /** The delivered YAML itself. */
  text: string;
  /** Notes for unknown fields dropped while parsing. */
  advisories?: string[];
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
  report: "any",
  steward: "any",
  subarchitect: "architect",
  tester: "any",
} as const satisfies Record<KernelStep, OutcomeExpectation>;

export type KernelTurnStep = keyof typeof KERNEL_TURN_STEPS;

export interface StepOutcomeContract {
  schema: z.ZodType<Outcome>;
  output?: OutputKindName;
  expectation?: OutcomeExpectation;
  taskKind?: TaskKind;
  extraFields: readonly string[];
}

export interface ExpectationOptions {
  /**
   * Whether the turn works a task; `false` rejects `ending`, which only a task
   * step can emit. Absent when no turn is reachable.
   */
  taskStep?: boolean;
  /**
   * Ids a `debtClosed` entry may name. Absent when no record tree is reachable
   * (a standalone outcome file): the id check cannot run then.
   */
  knownDebts?: ReadonlySet<string>;
}
