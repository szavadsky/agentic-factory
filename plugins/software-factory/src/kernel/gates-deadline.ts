/**
 * The gate deadline one gate exports to its command: on Windows, a gate's
 * declared `windowsTimeoutSec` wall as an absolute epoch-millisecond
 * deadline. The kernel stays runner-agnostic — it exports only the
 * deadline its own timeout already enforces; a command that wants a
 * budget of its own translates the remaining time itself.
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

/**
 * The deadline env one gate exports: its Windows override as an absolute
 * deadline from `nowMs`, or an explicit undefined when no valid override
 * applies — so runProcess deletes an inherited deadline instead of letting
 * a stale deadline leak into this gate.
 */
export function gateDeadlineEnv(
  gate: Pick<GateConfig, "windowsTimeoutSec">,
  platform: HostPlatform,
  nowMs: number = Date.now(),
): Record<string, string | undefined> {
  const override = windowsOverrideSec(gate, platform);
  return override === undefined
    ? { [GATE_DEADLINE_ENV]: undefined }
    : { [GATE_DEADLINE_ENV]: String(nowMs + override * 1000) };
}
