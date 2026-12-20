/** Shared turn-ask mapping: cached continuation variants and live-steer wrapping. */

import type { LiveAgents } from "../../harness/types.js";
import type { PromptLibrary } from "../prompts.js";
import { withFallbackNote } from "./chain-resume.js";
import { applyTurnMap, mappedAskResult } from "./turn-map.js";
import type { AgentTurnSpec, ChainInstruction, TurnMapFacts } from "./types.js";

/** One mapped instruction carrying only its prompt and immediate map bytes. */
function instructionFrom(mapped: {
  prompt: string;
  mapBytes?: number;
}): ChainInstruction {
  return {
    prompt: mapped.prompt,
    ...(mapped.mapBytes !== undefined ? { mapBytes: mapped.mapBytes } : {}),
  };
}

type TurnAskMapper = (
  key: string,
  render: () => string,
  note?: string,
) => ChainInstruction;

/**
 * Maps rendered asks with the continuation note applied before the ≤2 KiB
 * mapping. Raw renders are cached per key and mapped results per key+applied
 * note, so legs reuse renders and a relaunch note is not mapped twice.
 * `library`, when given, renders the overlayable instruction and map
 * templates through the turn's prompt overlays.
 */
export function turnAskMapper(
  values: () => Readonly<Record<string, unknown>>,
  facts: TurnMapFacts,
  register: (mapPath: string) => void,
  library?: PromptLibrary,
): TurnAskMapper {
  const rendered = new Map<string, string>();
  const mappedAsks = new Map<string, ChainInstruction>();
  return (key, render, note = "") => {
    const cachedRaw = rendered.get(key);
    const raw = cachedRaw ?? render();
    if (cachedRaw === undefined) rendered.set(key, raw);
    const prompt = withFallbackNote(raw, note);
    const applied = prompt === raw ? "" : note.trim();
    const cacheKey = `${key}\u0000${applied}`;
    const cached = mappedAsks.get(cacheKey);
    if (cached !== undefined) return cached;
    const instruction = instructionFrom(
      mappedAskResult(prompt, values(), facts, register, library),
    );
    mappedAsks.set(cacheKey, instruction);
    return instruction;
  };
}

/**
 * The same spec with live steering routed through the turn map: every other
 * live-agent operation delegates untouched, while a steering message is
 * mapped (and its map registered on this turn) before it is delivered.
 * Steering failures propagate to the caller.
 */
export function withMappedSteerSession(
  spec: AgentTurnSpec,
  outcomePath: string,
  turnMaps: string[],
  library?: PromptLibrary,
): AgentTurnSpec {
  const live = spec.onLive;
  if (live === undefined) return spec;
  const facts: TurnMapFacts = {
    outcomePath,
    cwd: spec.cwd,
    step: spec.meta.step,
    promptName: spec.target.prompt,
  };
  return {
    ...spec,
    onLive: (agents: LiveAgents) => {
      const steerSession = agents.steerSession?.bind(agents);
      if (steerSession === undefined) {
        live(agents);
        return;
      }
      const mapped: LiveAgents = {
        list: () => agents.list(),
        steer: (id, message) => agents.steer(id, message),
        steerSession: async (message) => {
          const ask = applyTurnMap(
            message,
            {},
            facts,
            (mapPath) => {
              turnMaps.push(mapPath);
            },
            library,
          );
          await steerSession(ask.prompt);
        },
      };
      live(mapped);
    },
  };
}
