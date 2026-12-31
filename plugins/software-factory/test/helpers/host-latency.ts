/**
 * Measured host speed scaling for test wait limits. Reads the slowdown factor
 * published by the test runner (`FACTORY_HOST_SPEED_SLOWDOWN`) and scales base
 * limits by `baseMs * slowdown * SAFETY_MARGIN`, never below `baseMs`.
 */
import { HOST_SPEED_SLOWDOWN_ENV } from "../../src/core/host-speed.js";
import { SAFETY_MARGIN } from "../../src/core/suite-limit.js";

/**
 * Unloaded-host allowance (ms) for timers that start at turn start and
 * therefore include a fake harness's process spawn. On this AV-protected
 * Windows host a spawn takes ~1.3s idle and ~10s loaded, which would otherwise
 * consume sub-second abort tiers before the fake even starts; loaded POSIX
 * spawns can likewise take seconds (record 00046).
 */
const BASE_SPAWN_ALLOWANCE_MS = process.platform === "win32" ? 20_000 : 4_000;

/**
 * Reads the measured host slowdown factor (>= 1) from `env`. Unset, blank,
 * invalid, or sub-1 values return 1 so a fast host never shortens a limit
 * below its base value.
 */
export function hostSlowdown(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[HOST_SPEED_SLOWDOWN_ENV];
  if (raw === undefined || raw.trim() === "") return 1;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
}

/**
 * Scales a base wait limit (ms) by the measured host slowdown and safety
 * margin, never returning less than `baseMs`.
 */
export function scaledWaitMs(
  baseMs: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (!Number.isFinite(baseMs) || baseMs <= 0) {
    throw new Error(
      `wait base duration must be a positive finite number, got ${baseMs}`,
    );
  }
  return Math.max(
    baseMs,
    Math.ceil(baseMs * hostSlowdown(env) * SAFETY_MARGIN),
  );
}

/** Returns the spawn allowance (ms) scaled by the measured host speed. */
export function spawnAllowanceMs(env: NodeJS.ProcessEnv = process.env): number {
  return scaledWaitMs(BASE_SPAWN_ALLOWANCE_MS, env);
}

/** Module-load spawn allowance (ms) scaled by the measured host speed. */
export const SPAWN_ALLOWANCE_MS = spawnAllowanceMs();
