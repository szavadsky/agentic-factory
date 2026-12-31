import { describe, expect, it } from "bun:test";
import path from "node:path";
import { makeFinding } from "../../src/core/checks/findings.js";
import type { CheckResult } from "../../src/core/checks/types.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { preexistingRed } from "../../src/kernel/baseline.js";
import { newGateFailures, runDeclaredGate } from "../../src/kernel/gates.js";
import {
  capGateOutput,
  gateEvidenceLines,
  normaliseGateReports,
} from "../../src/kernel/gates-normalise.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  isInfraCheck,
  isIncompleteGateEvidence,
} from "../../src/kernel/gate-predicates.js";
import { normaliseRoots } from "../../src/kernel/gate-evidence.js";

const BASE_ROOT = "/base/wt";
const TASK_ROOT = "/task/wt";

describe("gate identity replay across roots and file URLs", () => {
  it("normalises Windows, POSIX and UNC file URL roots at exact boundaries", () => {
    const winBase = normaliseRoots(
      "error: cannot load file:///C:/base/wt/src/a.ts",
      ["C:\\base\\wt"],
    );
    const winTask = normaliseRoots(
      "error: cannot load file:///C:/task/wt/src/a.ts",
      ["C:/task/wt"],
    );
    expect(winBase).toBe("error: cannot load <root>/src/a.ts");
    expect(winTask).toBe(winBase);

    const posixBase = normaliseRoots(
      "error: cannot load file:///base/wt/src/a.ts",
      [BASE_ROOT],
    );
    const posixTask = normaliseRoots(
      "error: cannot load file:///task/wt/src/a.ts",
      [TASK_ROOT],
    );
    expect(posixBase).toBe("error: cannot load <root>/src/a.ts");
    expect(posixTask).toBe(posixBase);

    expect(
      normaliseRoots("error: cannot load \\\\server\\share\\wt\\src\\a.ts", [
        "\\\\server\\share\\wt",
      ]),
    ).toBe("error: cannot load <root>/src/a.ts");
    // Outside every known root, paths keep their directories in display and
    // identity, including UNC paths that share a basename.
    expect(
      normaliseRoots("error: cannot load \\\\server\\share\\tmp\\a.ts", []),
    ).toBe("error: cannot load \\\\server\\share\\tmp\\a.ts");
    expect(
      normaliseRoots("error: cannot load //server/share/tmp/a.ts", []),
    ).toBe("error: cannot load //server/share/tmp/a.ts");
    expect(
      normaliseRoots("error: cannot load /tmp/a/gate/x.ts", [TASK_ROOT]),
    ).toBe("error: cannot load /tmp/a/gate/x.ts");
    expect(
      normaliseRoots("error: cannot load /tmp/b/gate/x.ts", [TASK_ROOT]),
    ).toBe("error: cannot load /tmp/b/gate/x.ts");
    expect(
      normaliseRoots("error: cannot load /task/wt2/x.ts", [TASK_ROOT]),
    ).toBe("error: cannot load /task/wt2/x.ts");
    expect(
      normaliseRoots("error: cannot load /task/wt/x.ts", [TASK_ROOT]),
    ).toBe("error: cannot load <root>/x.ts");
    expect(normaliseRoots("see https://server/share/a.ts", [])).toBe(
      "see https://server/share/a.ts",
    );
  });

  it("carries resolved relative and absolute gate scratch roots into capped evidence", async () => {
    const rootA = makeTmp("gate-scratch-cwd-a-");
    const rootB = makeTmp("gate-scratch-cwd-b-");
    const absA = makeTmp("gate-scratch-abs-a-");
    const absB = makeTmp("gate-scratch-abs-b-");
    const runAt = async (root: string, envValue: string) => {
      const gate = {
        id: "scratch",
        command:
          'printf "%s\\n" "$SCRATCH/src/fail.ts:7: error: shared"; exit 1',
        env: { SCRATCH: envValue },
      };
      const { check } = await runDeclaredGate(
        root,
        gate,
        undefined,
        undefined,
        undefined,
        { shellScratchProblems: () => [] },
      );
      return check;
    };
    try {
      const relA = await runAt(rootA, ".cache/gate");
      const relB = await runAt(rootB, ".cache/gate");
      for (const [check, root] of [
        [relA, rootA],
        [relB, rootB],
      ] as const) {
        expect(isInfraCheck(check)).toBe(false);
        expect(check.output).toContain("<root>/src/fail.ts:7: error: shared");
        const roots = (check.details as { roots?: string[] }).roots ?? [];
        expect(roots).toContain(root);
        expect(roots).toContain(path.resolve(root, ".cache/gate"));
      }
      expect(relB.output).toBe(relA.output);
      expect(
        newGateFailures(
          [relB],
          preexistingRed({ commit: "base", ok: false, checks: [relA] }),
        ),
      ).toEqual([]);

      const absoluteA = await runAt(rootA, absA);
      const absoluteB = await runAt(rootB, absB);
      for (const [check, root, scratch] of [
        [absoluteA, rootA, absA],
        [absoluteB, rootB, absB],
      ] as const) {
        expect(isInfraCheck(check)).toBe(false);
        expect(check.output).toContain("<root>/src/fail.ts:7: error: shared");
        const roots = (check.details as { roots?: string[] }).roots ?? [];
        expect(roots).toContain(root);
        expect(roots).toContain(path.resolve(scratch));
      }
      expect(absoluteB.output).toBe(absoluteA.output);
      expect(
        newGateFailures(
          [absoluteB],
          preexistingRed({
            commit: "base",
            ok: false,
            checks: [absoluteA],
          }),
        ),
      ).toEqual([]);
    } finally {
      for (const dir of [rootA, rootB, absA, absB]) {
        removeTreeSync(dir);
      }
    }
  });

  it("replays a file URL log red across moving roots without leaking a root", () => {
    const log = (root: string) =>
      [
        `error: cannot load file:///${root}/src/a.ts`,
        ...Array.from({ length: 160 }, (_, i) => `noise ${i}`),
      ].join("\n");
    const capped = (root: string) => capGateOutput(log(root), [root]);
    const check = (root: string): CheckResult => {
      const cap = capped(root);
      return {
        name: "node",
        ok: false,
        summary: "exit 1; output truncated for display",
        output: cap.output,
        fingerprint: "node",
        details: {
          roots: [root],
          findingSource: "log",
          outputTruncated: true,
          evidenceLines: gateEvidenceLines(cap.evidence),
        },
      };
    };
    const base = check("C:/base/wt");
    const task = check("C:/task/wt");
    const inherited = preexistingRed({
      commit: "base",
      ok: false,
      checks: [base],
    });
    expect(newGateFailures([task], inherited)).toEqual([]);
    expect(task.output).not.toContain("C:/task/wt");
  });

  it("replays SARIF file:///C:/ locations across roots", async () => {
    const gate = { id: "lint", command: "true", format: { sarif: "s.json" } };
    const report = (root: string) =>
      JSON.stringify({
        version: "2.1.0",
        runs: [
          {
            tool: { driver: { name: "eslint" } },
            results: [
              {
                ruleId: "no-unused-vars",
                level: "error",
                message: { text: "x" },
                locations: [
                  {
                    physicalLocation: {
                      artifactLocation: {
                        uri: `file:///${root}/src/a.ts`,
                      },
                      region: { startLine: 7 },
                    },
                  },
                ],
              },
            ],
          },
        ],
      });
    const base = await normaliseGateReports(
      gate,
      { exitCode: 1, log: "", sarif: report("C:/base/wt") },
      "C:/base/wt",
    );
    const task = await normaliseGateReports(
      gate,
      { exitCode: 1, log: "", sarif: report("C:/task/wt") },
      "C:/task/wt",
    );
    expect(base.findings[0]?.file).toBe("src/a.ts");
    expect(task.findings[0]?.file).toBe("src/a.ts");
    expect(task.findings[0]?.fingerprint).toBe(base.findings[0]?.fingerprint);
  });

  it("treats legacy report, regex and JUnit reds as incomplete before identity matching", () => {
    const finding = (file: string) =>
      makeFinding({
        check: "js",
        tool: "vitest",
        file,
        rule: "rule-a",
        severity: "error",
        message: "boom",
      });
    for (const file of [
      "C:/base/wt/src/a.test.ts",
      "C:\\base\\wt\\src\\a.test.ts",
    ]) {
      const legacyReport: CheckResult = {
        name: "js",
        ok: false,
        summary: "1 failing",
        output: "",
        fingerprint: "legacy",
        details: { roots: ["C:/base/wt"], findings: [finding(file)] },
      };
      expect(isIncompleteGateEvidence(legacyReport)).toBe(true);
      expect(
        preexistingRed({ commit: "base", ok: false, checks: [legacyReport] })
          .size,
      ).toBe(0);
      const taskReport: CheckResult = {
        ...legacyReport,
        details: {
          roots: ["C:/task/wt"],
          findingSource: "report",
          findings: [finding("src/a.test.ts")],
        },
      };
      expect(
        newGateFailures([taskReport], new Set()).map((c) => c.name),
      ).toEqual(["js"]);
      expect(isIncompleteGateEvidence(taskReport)).toBe(false);
    }

    const legacyRegex: CheckResult = {
      name: "cargo",
      ok: false,
      summary: "exit 101; output truncated for display",
      output: "tail",
      fingerprint: "regex",
      details: {
        roots: [BASE_ROOT],
        outputTruncated: true,
        findings: [
          makeFinding({
            check: "cargo",
            tool: "cargo",
            rule: "tests::early",
            severity: "error",
            message: "failed",
          }),
        ],
      },
    };
    expect(isIncompleteGateEvidence(legacyRegex)).toBe(true);
    expect(
      preexistingRed({ commit: "base", ok: false, checks: [legacyRegex] }).size,
    ).toBe(0);

    const legacyJunit: CheckResult = {
      name: "unit",
      ok: false,
      summary: "1 failing",
      output: "",
      fingerprint: "junit",
      details: {
        roots: [BASE_ROOT],
        junit: {
          cases: [{ name: "a", status: "fail" }],
          suiteFailed: false,
        },
      },
    };
    expect(isIncompleteGateEvidence(legacyJunit)).toBe(true);
    expect(
      preexistingRed({ commit: "base", ok: false, checks: [legacyJunit] }).size,
    ).toBe(0);
  });
});
