/** Every section a pack renders: one heading, one summary line and a pointer into the status data. */

import { z } from "zod";

/**
 * Every section rendered in the context pack, in render order. The preparer
 * chooses which sections are carried; each renders as its heading, one
 * deterministic summary line and a pointer into `context-data.json`.
 */
export const PACK_SECTIONS = [
  "paths",
  "tasks",
  "parked",
  "escalation",
  "pending",
  "agedReady",
  "planCheck",
  "planReview",
  "previousWaste",
  "assessment",
  "spikeProposals",
  "forwarded",
  "debts",
  "concernHistory",
  "openRecords",
  "codeMap",
  "infra",
  "baseGates",
  "testRuntimes",
  "steers",
  "pmAnswers",
  "intentChanges",
  "spikeFindings",
  "taskFiles",
] as const;

/** Schema for a pack section name. */
export const packSectionSchema = z.enum(PACK_SECTIONS);
