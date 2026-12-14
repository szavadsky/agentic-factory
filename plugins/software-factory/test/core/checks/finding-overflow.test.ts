import { describe, expect, it } from "bun:test";
import {
  capFindings,
  type Finding,
} from "../../../src/core/checks/findings.js";

function cappedFinding(index: number, severity: "error" | "warning"): Finding {
  return {
    check: "tests",
    tool: "ctrf",
    rule: `case-${index}`,
    severity,
    message: "failed",
    fingerprint: `fingerprint-${index}`,
  };
}

describe("capFindings", () => {
  it("keeps a complete error set at the cap", () => {
    const capped = capFindings(
      Array.from({ length: 200 }, (_, index) => cappedFinding(index, "error")),
    );
    expect(capped.findings).toHaveLength(200);
    expect(capped.overflow).toBeUndefined();
  });

  it("reports an error past the cap as an incomplete identity", () => {
    const capped = capFindings(
      Array.from({ length: 201 }, (_, index) => cappedFinding(index, "error")),
    );
    expect(capped.findings).toHaveLength(200);
    expect(capped.overflow).toEqual({
      dropped: 1,
      droppedErrors: 1,
      errors: 201,
    });
  });

  it("drops display-only overflow without losing failure identity", () => {
    const capped = capFindings([
      ...Array.from({ length: 200 }, (_, index) =>
        cappedFinding(index, "error"),
      ),
      cappedFinding(200, "warning"),
    ]);
    expect(capped.findings).toHaveLength(200);
    expect(
      capped.findings.every((finding) => finding.severity === "error"),
    ).toBe(true);
    expect(capped.overflow).toEqual({
      dropped: 1,
      droppedErrors: 0,
      errors: 200,
    });
  });
});
