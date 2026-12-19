/**
 * Shared check factories for the gate-identity replay guard tests: legacy
 * and complete red checks, infra checks, identity tails and cut seeding.
 */
import type { CheckResult } from "../../src/core/checks/types.js";
import {
  ledgerCheckIdentities,
  ledgerPreexistingKey,
} from "../../src/kernel/gate-identity-ledger-identities.js";
import { gateFailureIdentities } from "../../src/kernel/gates.js";
import type { KernelRuntime } from "../../src/kernel/types.js";

export function legacyCheck(
  name: string,
  output: string,
  root = "/old/root",
): CheckResult {
  return {
    name,
    ok: false,
    summary: "exit 1",
    output,
    fingerprint: name,
    details: { roots: [root] },
  };
}

export function completeCheck(
  name: string,
  output: string,
  root = "/run",
): CheckResult {
  return {
    name,
    ok: false,
    summary: "exit 1",
    output,
    fingerprint: name,
    details: { roots: [root], findingSource: "log" },
  };
}

export function infraCheck(name: string): CheckResult {
  return {
    name,
    ok: false,
    summary: "exit 126",
    output: "",
    fingerprint: name,
    details: { roots: ["/run"], kind: "infra", cause: "exit 126" },
  };
}

export function tailIdentitySet(check: CheckResult): Set<string> {
  return new Set([
    ...gateFailureIdentities(check),
    ...ledgerCheckIdentities(check).map((id) =>
      ledgerPreexistingKey(id.gate, id.fingerprint),
    ),
  ]);
}

export function cutsFor<
  T extends { slug?: unknown; step?: unknown; seq: number },
>(records: readonly T[]): T[] {
  return records
    .filter((record) => record.slug === "alpha" && record.step === "cut-gates")
    .sort((a, b) => b.seq - a.seq);
}

export async function seedCut(
  runtime: KernelRuntime,
  checks: CheckResult[],
  tree?: string,
) {
  return runtime.store.appendRecord(
    {
      iteration: 0,
      step: "cut-gates",
      slug: "alpha",
      round: 1,
      actor: "script",
      startedAt: new Date(0).toISOString(),
    },
    {
      ok: false,
      checks,
      ...(tree !== undefined ? { tree } : {}),
    },
  );
}
