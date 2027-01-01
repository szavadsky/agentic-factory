import type { GateAdjudication } from "./types.js";

export interface AdjudicationFailureUnit {
  label: string;
  texts: readonly string[];
}

/** Whether every charged red check is covered, and whether any covering judgement says broken-by-task. */
export interface GateAdjudicationCoverage {
  covered: boolean;
  broken: boolean;
  confirmed: GateAdjudication[];
}
