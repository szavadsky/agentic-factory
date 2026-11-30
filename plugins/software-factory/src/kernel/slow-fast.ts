/** The slow/fast gate seam: tier selection and the per-launch mode. */
import { makeCause } from "./cause.js";
import { resolveGates } from "./infra.js";
import { resolveSlowFastMode } from "./slow-fast-mode.js";
import { scriptMeta } from "./record.js";
import type {
  GateConfig,
  KernelRuntime,
  RunConfig,
  SlowFastMode,
} from "./types.js";
import type { ArtifactStore } from "./types/records.js";

export const SLOW_FAST_MODE_STEP = "slow-fast-mode";

/** The mode recorded by the latest launch, if any. */
async function lastRecordedMode(
  store: ArtifactStore,
): Promise<SlowFastMode | undefined> {
  const records = await store.listRecords();
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (record?.step === SLOW_FAST_MODE_STEP && record.slowFastMode)
      return record.slowFastMode;
  }
  return undefined;
}

/**
 * Resolves this launch's mode and writes it as a script record, also when it
 * equals the previous one. A run config without a `slowFastGate` block records
 * nothing and resolves `off`.
 */
export async function recordSlowFastMode(
  store: ArtifactStore,
  run: RunConfig,
): Promise<SlowFastMode> {
  if (run.slowFastGate === undefined) return "off";
  const mode = resolveSlowFastMode(run, await lastRecordedMode(store));
  await store.appendRecord(scriptMeta(0, SLOW_FAST_MODE_STEP), {
    ok: true,
    slowFastMode: mode,
    cause: makeCause("note", `slow/fast mode: ${mode}`),
  });
  return mode;
}

/** The gates a task check, merge check or baseline runs: untiered is fast. */
export function fastGates<T extends Pick<GateConfig, "tier">>(
  gates: readonly T[],
): T[] {
  return gates.filter((gate) => gate.tier !== "slow");
}

/** `runGates` options selecting only the fast tier. */
export function fastTierOnly(runtime: KernelRuntime): {
  only: ReadonlySet<string>;
} {
  const gates = resolveGates(runtime.store.goalDir, runtime.configs.repo.gates);
  return { only: new Set(fastGates(gates).map((gate) => gate.id)) };
}

/** `runGates` options selecting only the slow tier. */
export function slowTierOnly(runtime: KernelRuntime): {
  only: ReadonlySet<string>;
} {
  const gates = resolveGates(runtime.store.goalDir, runtime.configs.repo.gates);
  return {
    only: new Set(
      gates.filter((gate) => gate.tier === "slow").map((gate) => gate.id),
    ),
  };
}
