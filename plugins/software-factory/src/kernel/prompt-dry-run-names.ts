/** Prompt names rendered by the dry run and their turn-map classification. */

import {
  TURN_MAP_INSTRUCTION_TEMPLATE,
  TURN_MAP_TEMPLATE,
} from "./agent/turn-map.js";
import { FRONT_TYPE_PROMPT } from "./front-type.js";

/** Render target for names whose prompt is a shared partial rather than a standalone file. */
export const DRY_RUN_RENDER_TARGETS: Record<string, string> = {
  "architect-subarchitects": "include/architect/subarchitects",
};

/** Kernel turn prompts the runtime selects by code, not by a config prompt key. */
export const KERNEL_TURN_PROMPTS: readonly string[] = [
  "decider",
  "subarchitect-host",
  FRONT_TYPE_PROMPT,
];

/** Kernel turn prompts the legacy dry-run renders as bare names. */
export const RENDERED_TURN_PROMPTS: readonly string[] = [
  "subarchitect-host",
  FRONT_TYPE_PROMPT,
];

/** Message templates, partials and the subagent definition rendered raw, not mapped. */
export const RAW_PROMPTS: readonly string[] = [
  "architect-subarchitects",
  "bootstrap-assignment",
  "digest-steer",
  "gate-last-call",
  "merge-conflict",
  "pm-ladder",
  "pm-steer-inject",
  "resume",
  "saga-reminder",
  "standalone-upscope",
  "subarchitect-agent",
  TURN_MAP_INSTRUCTION_TEMPLATE,
  TURN_MAP_TEMPLATE,
];
