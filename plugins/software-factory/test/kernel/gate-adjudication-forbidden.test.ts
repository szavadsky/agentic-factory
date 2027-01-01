import { describe, expect, it } from "bun:test";
import type { CheckResult } from "../../src/core/checks/types.js";
import { gateAdjudicationCoverage } from "../../src/kernel/gate-adjudication.js";
import type { GateAdjudication } from "../../src/kernel/types.js";

function licenseFailure(spec: string, expression: string): CheckResult {
  return {
    name: "lint",
    ok: false,
    summary: "1 failing",
    output: `dependency license lint: ${spec}: license "${expression}" is outside the allowlist`,
    fingerprint: `fp:${spec}:${expression}`,
    details: { findingSource: "log" },
  };
}

function wrongRuleFor(gate: string): GateAdjudication {
  return {
    gate,
    disposition: "wrong-rule",
    evidence: "claimed license allowlist misfire",
  };
}

describe("wrong-rule license classification", () => {
  it("keeps forbidden dependency license classes broken", () => {
    const expressions = [
      "GPL-3.0",
      "GPLv2",
      "GPLv3",
      "AGPLv3",
      "GPL-3.0-only OR AGPL-3.0-only",
      "MIT AND GPL-3.0-only",
      "GPLv3 OR AGPLv3",
      "AGPL-3.0",
      "SSPL-1.0",
      "BUSL-1.1",
      "BSL-1.1",
      "Elastic-2.0",
      "PolyForm-Noncommercial-1.0.0",
      "Commons Clause",
      "UNLICENSED",
      "proprietary",
      "source-available",
    ];
    for (const expression of expressions) {
      const coverage = gateAdjudicationCoverage(
        [licenseFailure("gpl-helper@1.0.0", expression)],
        [wrongRuleFor("lint")],
      );
      expect(coverage).toEqual({
        covered: true,
        broken: true,
        confirmed: [],
      });
    }
  });

  it("clears allowed dual and permissive alternatives", () => {
    for (const expression of [
      "MIT OR GPL-3.0-only",
      "GPL-3.0-only OR MIT",
      "MIT OR GPLv3",
      "GPLv3 OR MIT",
      "(MIT OR GPL-3.0-or-later)",
      "BlueOak-1.0.0 OR GPL-3.0-only",
    ]) {
      const wrongRule = wrongRuleFor("lint");
      const coverage = gateAdjudicationCoverage(
        [licenseFailure("gpl-helper@1.0.0", expression)],
        [wrongRule],
      );
      expect(coverage).toEqual({
        covered: true,
        broken: false,
        confirmed: [wrongRule],
      });
    }
  });

  it("clears a permissive allowlist miss even when the package name carries forbidden words", () => {
    for (const spec of ["gpl-helper@1.0.0", "proprietary-ui@2.0.0"]) {
      for (const expression of ["BSD-1-Clause", "MIT", "BSL-1.0"]) {
        const wrongRule = wrongRuleFor("lint");
        const coverage = gateAdjudicationCoverage(
          [licenseFailure(spec, expression)],
          [wrongRule],
        );
        expect(coverage).toEqual({
          covered: true,
          broken: false,
          confirmed: [wrongRule],
        });
      }
    }
  });
});
