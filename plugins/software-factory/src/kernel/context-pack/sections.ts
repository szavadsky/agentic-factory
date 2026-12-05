/** Every section a pack renders: one-line summary plus link unless the preparer lists it full. */

import { z } from "zod";

/**
 * Every section rendered in the context pack, in render order. A section not
 * listed in `fullSections` renders as its heading, one deterministic summary
 * line and a pointer into `context-data.json`; the preparer lists the few
 * sections to paste in full.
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
  "outsideChanges",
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
