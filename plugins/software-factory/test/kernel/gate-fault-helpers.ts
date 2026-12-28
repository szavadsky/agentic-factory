import type { CheckResult } from "../../src/core/checks/types.js";
import { adjudicateInfraChecks } from "../../src/kernel/infra-verdict.js";
import type { KernelRuntime } from "../../src/kernel/types.js";

/** A gate wall timeout as the kernel reports it for infra adjudication. */
export function timedOutCheck(output = "", name = "tests"): CheckResult {
  return {
    name,
    ok: false,
    summary: "timed out after 1s",
    output,
    fingerprint: "fp-timeout",
    details: { kind: "infra" },
  };
}

/** One adjudication of synthetic gate checks for a task slug. */
export function adjudicateGateChecks(
  runtime: KernelRuntime,
  slug: string,
  checks: CheckResult[],
) {
  return adjudicateInfraChecks(
    runtime,
    1,
    "checks",
    runtime.paths.goalCheckout,
    checks,
    new Set(),
    { slug, round: 1, lock: true },
  );
}
