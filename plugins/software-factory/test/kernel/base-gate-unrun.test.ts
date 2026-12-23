import { describe, expect, it } from "bun:test";
import { formatBaseGates, withUnrunGates } from "../../src/kernel/baseline.js";
import { script } from "./helpers.js";

describe("gates the base did not run", () => {
  const check = (name: string, ok: boolean, output = "") => ({
    name,
    ok,
    summary: ok ? "pass" : "exit 1",
    output,
    fingerprint: `${name}:${ok}`,
  });
  const base = {
    commit: "abcdef1234567890",
    ok: true,
    checks: [check("fast", true)],
  };
  const tester = (seq: number, patch: Parameters<typeof script>[1]) =>
    script(seq, { step: "tester", endedAt: "2026-01-01T00:00:00Z", ...patch });
  const gates = [{ id: "fast" }, { id: "slow" }, { id: "never" }];

  it("names each with the tester's last verdict, commit and failing cases", () => {
    const red = {
      ...check("slow", false),
      details: {
        findings: [
          {
            check: "slow",
            tool: "bun",
            severity: "error",
            file: "test/a.test.ts",
            message: "adds",
            fingerprint: "f1",
          },
        ],
      },
    };
    const records = [
      tester(1, { commit: "1111111111aaaa", checks: [check("slow", true)] }),
      tester(2, { commit: "2222222222bbbb", checks: [red] }),
      // Neither a killed run nor a gate that could not run is a verdict.
      tester(3, { skipped: true, checks: [check("slow", true)] }),
      tester(4, {
        checks: [{ ...check("slow", false), details: { kind: "infra" } }],
      }),
    ];
    expect(formatBaseGates(withUnrunGates(base, records, gates))).toBe(
      [
        "gates the base did not run:",
        "  - slow: tester red at 2222222222: test/a.test.ts > adds",
        "  - never: no tester verdict",
        "  base abcdef1234: green",
      ].join("\n"),
    );
  });

  it("lists no cases for console-only reds and admits an unrecorded commit", () => {
    const records = [
      tester(1, { checks: [check("slow", false, "boom at line 3")] }),
    ];
    expect(
      formatBaseGates(withUnrunGates(base, records, gates.slice(0, 2))),
    ).toContain("- slow: tester red at an unrecorded commit\n");
  });

  it("counts the failing cases past the cap", () => {
    const findings = Array.from({ length: 23 }, (_, i) => ({
      check: "slow",
      tool: "bun",
      severity: "error",
      message: `case ${i}`,
      fingerprint: `f${i}`,
    }));
    const records = [
      tester(1, {
        checks: [{ ...check("slow", false), details: { findings } }],
      }),
    ];
    const text = formatBaseGates(withUnrunGates(base, records, gates));
    expect(text).toContain("case 19; +3 more");
    expect(text).not.toContain("case 20");
  });

  it("leaves a base that ran every gate, or no base, as it was", () => {
    expect(withUnrunGates(base, [], [{ id: "fast" }])).toBe(base);
    expect(withUnrunGates(undefined, [], gates)).toBeUndefined();
  });

  it("counts a gate one repo of the set did not run", () => {
    const repo = (name: string, checks: ReturnType<typeof check>[]) => ({
      repo: name,
      commit: base.commit,
      ok: true,
      checks,
    });
    const set = {
      ...base,
      repos: [repo("app", [check("fast", true)]), repo("lib", [])],
    };
    expect(withUnrunGates(set, [], [{ id: "fast" }])?.unrun).toEqual([
      { name: "fast" },
    ]);
  });
});
