/**
 * Extra budget for timers that start at turn start and therefore include
 * the fake harness's process spawn. On this AV-protected Windows host a
 * spawn takes ~1.3s idle and ~10s loaded, which would otherwise consume
 * sub-second abort tiers before the fake even starts; elsewhere spawns
 * are fast and the original tier shapes stand. Override with
 * FACTORY_TEST_SPAWN_ALLOWANCE_MS (milliseconds) when needed.
 */
const fromEnv = Number(process.env.FACTORY_TEST_SPAWN_ALLOWANCE_MS);

export const SPAWN_ALLOWANCE_MS =
  process.env.FACTORY_TEST_SPAWN_ALLOWANCE_MS !== undefined &&
  Number.isFinite(fromEnv)
    ? fromEnv
    : process.platform === "win32"
      ? 20_000
      : 0;
