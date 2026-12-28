/**
 * Legacy gate deadline env helpers: gate commands now export an active-time
 * run budget and clear the deadline env. Retained for callers that still read
 * a declared-wall deadline.
 */
import type { HostPlatform } from "../core/os/types.js";
import type { GateConfig } from "./types.js";

/** The environment variable carrying a gate's exported deadline (epoch ms). */
export const GATE_DEADLINE_ENV = "FACTORY_GATE_DEADLINE_AT_MS";

/** A declared wall in seconds when positive and finite, otherwise undefined. */
export function validWallSec(wall: unknown): number | undefined {
  return typeof wall === "number" && Number.isFinite(wall) && wall > 0
    ? wall
    : undefined;
}

/** A gate's Windows-only wall override on Windows; nothing elsewhere. */
export function windowsOverrideSec(
  gate: Pick<GateConfig, "windowsTimeoutSec">,
  platform: HostPlatform,
): number | undefined {
  return platform === "windows"
    ? validWallSec(gate.windowsTimeoutSec)
    : undefined;
}
