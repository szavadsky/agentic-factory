/**
 * A gate's definition key: what decides its verdict. The tree and this key
 * together name a recorded gate result, so an edited command, env, format or
 * tier never reuses the old verdict after a resume.
 */
import type { CheckResult } from "../core/checks/types.js";
import type { GateConfig } from "./types.js";

/** The detail field a gate check carries its definition key in. */
const GATE_DEFINITION_DETAIL = "gateDefinition";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, canonical(entry)]),
    );
  }
  return value;
}

/** The gate's definition key: command, env, format and tier; not its id or policy. */
export function gateDefinition(gate: GateConfig): string {
  return JSON.stringify(
    canonical({
      command: gate.command,
      env: gate.env,
      format: gate.format,
      tier: gate.tier ?? "fast",
    }),
  );
}

/** The definition key a recorded gate check ran under, when it carries one. */
export function gateDefinitionOf(check: CheckResult): string | undefined {
  const details = check.details;
  if (typeof details !== "object" || details === null) return undefined;
  const value = (details as { gateDefinition?: unknown }).gateDefinition;
  return typeof value === "string" ? value : undefined;
}

/** Stamps a fresh gate check with the definition key that produced it. */
export function stampGateDefinition(
  check: CheckResult,
  definition: string,
): CheckResult {
  const details =
    typeof check.details === "object" && check.details !== null
      ? { ...(check.details as Record<string, unknown>) }
      : {};
  details[GATE_DEFINITION_DETAIL] = definition;
  return { ...check, details };
}
