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
  StepRecord,
} from "./types.js";
import type { ArtifactStore } from "./types/stores.js";

export const SLOW_FAST_MODE_STEP = "slow-fast-mode";

/** The mode the latest launch recorded among `records`, if any. */
export function latestRecordedMode(
  records: readonly StepRecord[],
): SlowFastMode | undefined {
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
  const latest = await store.records.latestForStep(SLOW_FAST_MODE_STEP);
  const previous =
    latest === undefined
      ? undefined
      : (latest.slowFastMode ?? latestRecordedMode(await store.listRecords()));
  const mode = resolveSlowFastMode(run, previous);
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

/** The resolved fast-tier gates for this launch (untiered is fast). */
export function fastTierGates(runtime: KernelRuntime): GateConfig[] {
  return fastGates(
    resolveGates(runtime.store.goalDir, runtime.configs.repo.gates),
  );
}

/** `runGates` options selecting only the fast tier. */
export function fastTierOnly(runtime: KernelRuntime): {
  only: ReadonlySet<string>;
} {
  return { only: new Set(fastTierGates(runtime).map((gate) => gate.id)) };
}

/**
 * The `slow_gates` prompt variable: one `- id — describe` line per slow gate
 * while the launch's mode is not `off`; empty when the mode is off or no slow
 * gate exists, which keeps the QA overlay out of the prompt.
 */
export function slowGatesText(runtime: KernelRuntime): string {
  if ((runtime.slowFastMode ?? "off") === "off") return "";
  const gates = resolveGates(runtime.store.goalDir, runtime.configs.repo.gates);
  return gates
    .filter((gate) => gate.tier === "slow")
    .map((gate) => `- ${gate.id}${gate.describe ? ` — ${gate.describe}` : ""}`)
    .join("\n");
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
