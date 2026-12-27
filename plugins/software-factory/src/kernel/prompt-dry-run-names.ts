/** Prompt names rendered by the dry run, kernel-selected prompt names, and their launch-folder classification. */

import { LAUNCH_FOLDER_TEMPLATE } from "./agent/launch-folder-ask.js";
import { FRONT_TYPE_PROMPT } from "./front-type.js";

/** Kernel turn prompts the runtime selects by code, not by a config prompt key. */
export const KERNEL_TURN_PROMPTS: readonly string[] = [
  "decider",
  FRONT_TYPE_PROMPT,
];

/** Message templates the kernel renders itself, by bare name. */
export const KERNEL_MESSAGE_PROMPTS: readonly string[] = [
  "architect-repair",
  "bootstrap-assignment",
  "cleanliness-revision",
  "delivery-repair",
  "digest-steer",
  "digest-steer-repair",
  "gate-last-call",
  "goal-change-note",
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
  "spike-report-gate",
  "standalone-upscope",
  "steward-red-gate",
  "unfinished-turn",
];

/** Message templates rendered without a launch folder. */
export const RAW_PROMPTS: readonly string[] = [
  "bootstrap-assignment",
  "cleanliness-revision",
  "digest-steer",
  "digest-steer-repair",
  "gate-last-call",
  "goal-change-note",
  "infra-incident",
  "intent-annotate",
  "intent-carry",
  "merge-conflict",
  "pm-ladder",
  "pm-steer-inject",
  "pm-mode",
  "resume",
  "saga-reminder",
  "standalone-upscope",
  "steward-red-gate",
  LAUNCH_FOLDER_TEMPLATE,
];
