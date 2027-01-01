import { parseSilentMinutes } from "../harness/silence-probe.js";
import type { SilenceProbeExchange } from "../harness/silence-probe-types.js";
import type { PromptLibrary } from "./prompts-types.js";

/** The mid-turn silence probe a turn carries: the overlayable text and its reply parse. */
export function silenceProbeExchange(
  prompts: PromptLibrary,
): SilenceProbeExchange {
  return {
    text: prompts.render("silence-probe").trim(),
    parseMinutes: parseSilentMinutes,
  };
}
