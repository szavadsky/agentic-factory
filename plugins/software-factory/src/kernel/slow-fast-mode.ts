/** The per-launch slow/fast mode: its vocabulary and the rotation rule. */
import { z } from "zod";
import type { SlowFastMode } from "./types/config.js";

export const slowFastModeSchema = z.enum([
  "off",
  "steer",
  "separate",
] as const satisfies readonly SlowFastMode[]);

/**
 * The mode this launch runs under. A single mode is fixed; a list takes the
 * entry after the last recorded mode, and starts at its head when none is
 * recorded or the record names a mode the list no longer holds.
 */
export function resolveSlowFastMode(
  run: {
    slowFastGate?: { mode: SlowFastMode | readonly SlowFastMode[] };
  },
  lastRecordedMode?: SlowFastMode,
): SlowFastMode {
  const configured = run.slowFastGate?.mode;
  if (configured === undefined) return "off";
  if (typeof configured === "string") return configured;
  const last =
    lastRecordedMode === undefined ? -1 : configured.indexOf(lastRecordedMode);
  return configured[(last + 1) % configured.length] as SlowFastMode;
}
