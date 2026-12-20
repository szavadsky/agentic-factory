/**
 * Resolved gate catalog for dev CI/CD incident matching: the repo's gates and
 * its tests-gate fallback, shared by admission and derivation so both resolve
 * the target gate by the same rule.
 */

import type {
  DevCicdGateCatalog,
  DevCicdGateInput,
  DevCicdGateSource,
} from "./dev-cicd-types.js";
import { resolveDevCicdGateName } from "./gate-identity-ledger-identities.js";
import { resolveGates } from "./infra.js";
import { fastGates } from "./slow-fast.js";
import type { GateConfig, OpenDevCicdConcern } from "./types.js";

/** The gate id this repo uses for its suite, else its single JUnit owner. */
export function testsGateFrom(
  gates: readonly GateConfig[],
): GateConfig | undefined {
  const named = gates.find((gate) => gate.id === "tests" || gate.id === "test");
  if (named) return named;
  const junit = gates.filter((gate) => gate.format?.junit !== undefined);
  return junit.length === 1 ? junit[0] : undefined;
}

/** Resolve the repo's gates and tests fallback once for incident matching. */
export function devCicdGateCatalog(
  source: DevCicdGateSource,
): DevCicdGateCatalog {
  const gates = resolveGates(source.store.goalDir, source.configs.repo.gates);
  const fallbackGate = testsGateFrom(fastGates(gates)) ?? testsGateFrom(gates);
  return { gates, ...(fallbackGate ? { fallbackGate } : {}) };
}

/** Resolve a gate catalog from either a source or an already-resolved catalog. */
export function resolveDevCicdGateCatalog(
  input: DevCicdGateInput,
): DevCicdGateCatalog {
  return "gates" in input ? input : devCicdGateCatalog(input);
}

/** Resolve one concern's target gate with the admission gate-name rule. */
export function devCicdGateNameFor(
  input: DevCicdGateInput,
  concern: Pick<OpenDevCicdConcern, "summary" | "evidence">,
): string {
  const { gates, fallbackGate } = resolveDevCicdGateCatalog(input);
  return resolveDevCicdGateName(gates, concern, fallbackGate);
}
