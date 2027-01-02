/** Prompt names rendered by the dry run, kernel-selected prompt names, and their launch-folder classification. */

import { LAUNCH_FOLDER_TEMPLATE } from "./agent/launch-folder-ask.js";
import { ARCHITECT_BRIEF_PROMPT } from "./architect-call.js";
import { FRONT_TYPE_PROMPT } from "./prompt-flow-names.js";
import { TECH_LEAD_REVIEW_PROMPT } from "./steps.js";

/** Kernel turn prompts the runtime selects by code, not by a config prompt key. */
export const KERNEL_TURN_PROMPTS: readonly string[] = [
  "stopped-task-settler",
  ARCHITECT_BRIEF_PROMPT,
  FRONT_TYPE_PROMPT,
  TECH_LEAD_REVIEW_PROMPT,
];

/** The boundary step that runs a kernel-named prompt beside its configured one. */
export const KERNEL_PROMPT_STEPS: Readonly<Record<string, string>> = {
  [ARCHITECT_BRIEF_PROMPT]: "architect",
  [TECH_LEAD_REVIEW_PROMPT]: "techlead",
};

/** Message templates the kernel renders itself, by bare name. */
export const KERNEL_MESSAGE_PROMPTS: readonly string[] = [
  "architect-repair",
  "cleanliness-revision",
  "delivery-repair",
  "digest-steer",
  "digest-steer-repair",
  "gate-last-call",
  "infra-incident",
  "intent-annotate",
  "intent-carry",
  LAUNCH_FOLDER_TEMPLATE,
  "merge-conflict",
  "pack-code-map",
  "pack-debt-register",
  "pack-parked-by-cause",
  "pack-plan-review",
  "pack-spike-proposals",
  "pm-ladder",
  "pm-steer-inject",
  "pm-mode",
  "resume",
  "saga-reminder",
  "silence-probe",
  "spike-report-gate",
  "standalone-upscope",
  "steward-red-gate",
  "unfinished-turn",
];

/** Message templates rendered without a launch folder. */
export const RAW_PROMPTS: readonly string[] = [
  "cleanliness-revision",
  "digest-steer",
  "digest-steer-repair",
  "gate-last-call",
  "infra-incident",
  "intent-annotate",
  "intent-carry",
  "merge-conflict",
  "pm-ladder",
  "pm-steer-inject",
  "pm-mode",
  "resume",
  "saga-reminder",
  "silence-probe",
  "standalone-upscope",
  "steward-red-gate",
  LAUNCH_FOLDER_TEMPLATE,
];
