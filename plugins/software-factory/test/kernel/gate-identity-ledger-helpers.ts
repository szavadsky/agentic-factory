import { makeFinding } from "../../src/core/checks/findings.js";
import type { CheckResult } from "../../src/core/checks/types.js";
import type { Concern } from "../../src/kernel/types.js";

export function makeSlowJunitCheck(
  gate: string,
  cases: Array<{ id: string; rule: string; message?: string }>,
): CheckResult {
  const findings = cases.map((c) =>
    makeFinding(
      {
        check: gate,
        tool: "junit",
        file: "test/e2e.test.ts",
        rule: c.rule,
        severity: "error",
        message: c.message ?? "failed",
      },
      c.id,
    ),
  );
  return {
    name: gate,
    ok: false,
    summary: `${findings.length} failing: ${cases.map((c) => c.rule).join(", ")}`,
    output: "",
    fingerprint: `check-${gate}`,
    details: { findings, findingSource: "report" },
  };
}

export function slowGateConcern(gate: string): Concern {
  return {
    kind: "risk",
    calibration: "architect",
    text: `slow gate ${gate} is red`,
    evidence: gate,
  };
}
