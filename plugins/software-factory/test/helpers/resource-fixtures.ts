import type { MachineResourceSnapshot } from "../../src/core/lease-store-types.js";
import type { ConfigBundle } from "../../src/kernel/types.js";

/** A machine resource snapshot with overridable fields for lease tests. */
export function makeSnapshot(
  overrides: Partial<MachineResourceSnapshot> = {},
): MachineResourceSnapshot {
  return {
    totalCores: 8,
    totalMemoryMb: 16_384,
    freeCores: 6,
    freeMemoryMb: 10_240,
    freeCpuPercent: 75,
    ...overrides,
  };
}

/** A minimal loaded config bundle carrying the supplied repo gates. */
export function makeConfigs(
  gates: ConfigBundle["repo"]["gates"],
): ConfigBundle {
  return {
    repo: {
      baseBranch: "main",
      artifactRoot: ".factory/artifacts",
      setup: [],
      gates,
      semaphores: [],
      requireGates: false,
      gateBaseline: false,
    },
    process: {
      taskTypes: {},
      flows: {},
      boundary: {},
      semaphores: [],
    },
    run: {
      aliases: {},
      harnesses: {},
      limits: { maxParallel: 1 },
      semaphores: [],
    },
  } as unknown as ConfigBundle;
}
