import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import {
  gateFailureIdentities,
  gateSignatures,
  newGateFailures,
  runGates,
} from "../../src/kernel/gates.js";
import { runtimeWith } from "./helpers.js";

/** A CTRF report: one failed vitest case under a passing suite summary. */
const CTRF_REPORT = JSON.stringify({
  reportFormat: "CTRF",
  specVersion: "0.3.0",
  reportId: "00000000-0000-4000-8000-000000000011",
  results: {
    tool: { name: "vitest" },
    summary: {
      tests: 1,
      passed: 0,
      failed: 1,
      pending: 0,
      skipped: 0,
      other: 0,
      start: 0,
      stop: 1,
    },
    tests: [
      {
        name: "subtracts",
        status: "failed",
        duration: 1,
        filePath: "src/sum.test.ts",
        testId: "sum-subtracts",
        message: "expected 1 to be -1",
      },
    ],
  },
});

/** A SARIF log: one eslint error at a known file and line. */
const SARIF_LOG = JSON.stringify({
  version: "2.1.0",
  runs: [
    {
      tool: {
        driver: { name: "eslint", rules: [{ id: "no-unused-vars" }] },
      },
      results: [
        {
          ruleId: "no-unused-vars",
          level: "error",
          message: { text: "'x' is assigned a value but never used" },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: "src/a.ts" },
                region: { startLine: 7 },
              },
            },
          ],
        },
      ],
    },
  ],
});

describe("a CTRF gate", () => {
  it("names a failing CTRF case even though the command exits 0", async () => {
    const root = makeTmp("gate-ctrf-");
    try {
      fs.writeFileSync(path.join(root, "ctrf.json"), CTRF_REPORT);
      const gate = {
        id: "js",
        command: 'mkdir -p reports && cp ctrf.json "$PWD/reports/ctrf.json"',
        format: { ctrf: "reports/ctrf.json" },
      };
      const [run] = await runGates(runtimeWith(root, [gate]), root);
      expect(run!.ok).toBe(false);
      expect(run!.summary).toBe("1 failing: src/sum.test.ts > subtracts");
      expect([...gateSignatures(run!)]).toEqual([
        "js > src/sum.test.ts > subtracts",
      ]);
      expect(run!.details).toMatchObject({
        findings: [
          {
            check: "js",
            tool: "vitest",
            file: "src/sum.test.ts",
            rule: "subtracts",
            severity: "error",
          },
        ],
      });
      expect(fs.existsSync(path.join(root, "reports/ctrf.json"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a SARIF gate", () => {
  it("names a SARIF result at its file and line", async () => {
    const root = makeTmp("gate-sarif-");
    try {
      fs.writeFileSync(path.join(root, "sarif.json"), SARIF_LOG);
      const gate = {
        id: "lint",
        command: "mkdir -p reports && cp sarif.json reports/sarif.json; exit 1",
        format: { sarif: "reports/sarif.json" },
      };
      const [run] = await runGates(runtimeWith(root, [gate]), root);
      expect(run!.ok).toBe(false);
      expect(run!.summary).toBe("1 failing: src/a.ts > no-unused-vars");
      expect(run!.details).toMatchObject({
        findings: [
          {
            tool: "eslint",
            file: "src/a.ts",
            line: 7,
            rule: "no-unused-vars",
            severity: "error",
          },
        ],
      });
      expect(fs.existsSync(path.join(root, "reports/sarif.json"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("is red for the same SARIF log when the command exits 0", async () => {
    const root = makeTmp("gate-sarif-zero-");
    try {
      fs.writeFileSync(path.join(root, "sarif.json"), SARIF_LOG);
      const gate = {
        id: "lint",
        command: "mkdir -p reports && cp sarif.json reports/sarif.json",
        format: { sarif: "reports/sarif.json" },
      };
      const [run] = await runGates(runtimeWith(root, [gate]), root);
      expect(run!.ok).toBe(false);
      expect(run!.summary).toBe("1 failing: src/a.ts > no-unused-vars");
      expect(run!.details).toMatchObject({
        findings: [
          {
            tool: "eslint",
            file: "src/a.ts",
            line: 7,
            rule: "no-unused-vars",
            severity: "error",
          },
        ],
      });
      expect(fs.existsSync(path.join(root, "reports/sarif.json"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("declared gate report anomalies", () => {
  it("is green with a note for a zero-test JUnit report on exit 0", async () => {
    const root = makeTmp("gate-junit-empty-");
    try {
      const gate = {
        id: "unit",
        command:
          'mkdir -p reports && printf \'%s\\n\' \'<?xml version="1.0" encoding="UTF-8"?>\' \'<testsuites tests="0" failures="0" errors="0">\' \'  <testsuite name="empty" tests="0" failures="0" errors="0" />\' \'</testsuites>\' > reports/junit.xml',
        format: { junit: "reports/junit.xml" },
      };
      const [run] = await runGates(runtimeWith(root, [gate]), root);
      expect(run!.ok).toBe(true);
      expect(run!.summary.startsWith("pass; note: empty JUnit report")).toBe(
        true,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("records a malformed SARIF report as a note on an exit-0 pass", async () => {
    const root = makeTmp("gate-sarif-malformed-");
    try {
      const gate = {
        id: "lint",
        command: "mkdir -p reports && echo 'not sarif' > reports/sarif.json",
        format: { sarif: "reports/sarif.json" },
      };
      const [run] = await runGates(runtimeWith(root, [gate]), root);
      expect(run!.ok).toBe(true);
      expect(
        run!.summary.startsWith("pass; note: SARIF report is not JSON"),
      ).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("gate env values", () => {
  it("keeps an absolute value and resolves a relative one inside the worktree", async () => {
    const root = makeTmp("gate-env-");
    try {
      const absolute = `${path.join(root, "absolute")}/`;
      const gate = {
        id: "env",
        command:
          'test -d "$REL_DIR" && printf "%s\\n%s\\n" "$ABS_DIR" "$REL_DIR" > env.txt',
        env: { ABS_DIR: absolute, REL_DIR: "relative" },
      };
      const [run] = await runGates(runtimeWith(root, [gate]), root);
      expect(run!.ok).toBe(true);
      const lines = fs
        .readFileSync(path.join(root, "env.txt"), "utf8")
        .trimEnd()
        .split("\n");
      expect(lines[0]).toBe(absolute);
      expect(lines[1]).toBe(path.join(root, "relative"));
      expect(fs.existsSync(path.join(root, "relative"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads a report written inside a gate env dir and removes the dir on failure too", async () => {
    const root = makeTmp("gate-env-report-");
    try {
      const gate = {
        id: "unit",
        command:
          'printf \'%s\\n\' \'<?xml version="1.0"?><testsuites tests="1" failures="1" errors="0"><testsuite name="s" tests="1" failures="1" errors="0"><testcase name="t"><failure message="boom"/></testcase></testsuite></testsuites>\' > "$TMPDIR/junit.xml"; exit 1',
        env: { TMPDIR: ".cache/gate" },
        format: { junit: ".cache/gate/junit.xml" },
      };
      const [run] = await runGates(runtimeWith(root, [gate]), root);
      expect(run!.ok).toBe(false);
      expect(run!.summary).toContain("1 failing");
      expect(fs.existsSync(path.join(root, ".cache/gate"))).toBe(false);
      expect(fs.existsSync(path.join(root, ".cache"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a gate with no report", () => {
  it("works by exit code and log", async () => {
    const root = makeTmp("gate-log-");
    try {
      const gate = {
        id: "types",
        command:
          "echo \"src/a.ts(12,3): error TS2322: Type 'string' is not assignable\"; exit 1",
      };
      const [run] = await runGates(runtimeWith(root, [gate]), root);
      expect(run!.ok).toBe(false);
      expect(run!.summary).toBe("exit 1");
      expect([...gateSignatures(run!)]).toEqual([
        "line: src/a.ts(12,3): error TS2322: Type 'string' is not assignable",
      ]);
      expect(run!.details).toMatchObject({
        findings: [
          {
            check: "types",
            tool: "log",
            file: "src/a.ts",
            line: 12,
            severity: "error",
            message: "error TS2322: Type 'string' is not assignable",
          },
        ],
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("adjudicates a shell-only gate fixture by exit code and log, plus optional regexes", async () => {
    const baseRoot = makeTmp("gate-shell-base-");
    const taskRoot = makeTmp("gate-shell-task-");
    try {
      const baseGate = {
        id: "shell-check",
        command: 'echo "check failed: missing manifest in $(pwd)/dist"; exit 2',
      };
      const [baseRed] = await runGates(
        runtimeWith(baseRoot, [baseGate]),
        baseRoot,
      );
      const preexisting = gateFailureIdentities(baseRed!);

      const sameTaskGate = {
        id: "shell-check",
        command: 'echo "check failed: missing manifest in $(pwd)/dist"; exit 2',
      };
      const [sameRun] = await runGates(
        runtimeWith(taskRoot, [sameTaskGate]),
        taskRoot,
      );
      expect(sameRun!.ok).toBe(false);
      expect(sameRun!.summary).toBe("exit 2");
      expect(newGateFailures([sameRun!], preexisting)).toEqual([]);

      const extraTaskGate = {
        id: "shell-check",
        command:
          'echo "check failed: missing manifest in $(pwd)/dist"; echo "check failed: bad checksum"; exit 2',
      };
      const [extraRun] = await runGates(
        runtimeWith(taskRoot, [extraTaskGate]),
        taskRoot,
      );
      expect(
        newGateFailures([extraRun!], preexisting).map((c) => c.name),
      ).toEqual(["shell-check"]);

      const regexGate = {
        id: "shell-regex",
        command:
          'echo "FAIL rule-alpha (12ms)"; echo "info: ignored detail"; exit 1',
        format: {
          regex: [{ pattern: "^FAIL (?<rule>\\S+)", tool: "shell" }],
        },
      };
      const [regexBase] = await runGates(
        runtimeWith(baseRoot, [regexGate]),
        baseRoot,
      );
      const [regexRepeat] = await runGates(
        runtimeWith(taskRoot, [
          {
            ...regexGate,
            command:
              'echo "FAIL rule-alpha (99ms)"; echo "info: different detail"; exit 1',
          },
        ]),
        taskRoot,
      );
      expect([...gateSignatures(regexBase!)]).toEqual([
        "shell-regex > rule-alpha",
      ]);
      expect(
        newGateFailures([regexRepeat!], gateFailureIdentities(regexBase!)),
      ).toEqual([]);
    } finally {
      fs.rmSync(baseRoot, { recursive: true, force: true });
      fs.rmSync(taskRoot, { recursive: true, force: true });
    }
  });
});

function ctrfWithFailures(count: number): string {
  return JSON.stringify({
    reportFormat: "CTRF",
    specVersion: "0.3.0",
    reportId: "00000000-0000-4000-8000-000000000021",
    results: {
      tool: { name: "vitest" },
      summary: {
        tests: count,
        passed: 0,
        failed: count,
        pending: 0,
        skipped: 0,
        other: 0,
        start: 0,
        stop: 1,
      },
      tests: Array.from({ length: count }, (_, index) => ({
        name: `case-${String(index).padStart(3, "0")}`,
        status: "failed",
        duration: 1,
        filePath: "test/all.test.ts",
        testId: `case-${index}`,
        message: "expected true",
      })),
    },
  });
}

describe("a report past the finding cap", () => {
  it("charges an error the record cannot list", async () => {
    const baseRoot = makeTmp("gate-cap-base-");
    const taskRoot = makeTmp("gate-cap-task-");
    try {
      const gate = {
        id: "js",
        command: "mkdir -p reports && cp ctrf.json reports/ctrf.json",
        format: { ctrf: "reports/ctrf.json" },
      };

      fs.writeFileSync(path.join(baseRoot, "ctrf.json"), ctrfWithFailures(200));
      const [base] = await runGates(runtimeWith(baseRoot, [gate]), baseRoot);
      expect(base!.ok).toBe(false);
      expect(base!.details).not.toHaveProperty("findingOverflow");

      fs.writeFileSync(path.join(taskRoot, "ctrf.json"), ctrfWithFailures(200));
      const [same] = await runGates(runtimeWith(taskRoot, [gate]), taskRoot);
      expect(newGateFailures([same!], gateFailureIdentities(base!))).toEqual(
        [],
      );

      fs.writeFileSync(path.join(taskRoot, "ctrf.json"), ctrfWithFailures(201));
      const [extra] = await runGates(runtimeWith(taskRoot, [gate]), taskRoot);
      expect(extra!.ok).toBe(false);
      expect(
        extra!.summary.startsWith("201 failing: test/all.test.ts > case-000"),
      ).toBe(true);
      expect(extra!.details).toMatchObject({
        findingSource: "report",
        findingOverflow: { dropped: 1, droppedErrors: 1, errors: 201 },
        identityIncomplete: true,
      });
      expect(
        (extra!.details as { findings?: unknown[] }).findings,
      ).toHaveLength(200);
      expect(
        newGateFailures([extra!], gateFailureIdentities(base!)).map(
          (check) => check.name,
        ),
      ).toEqual(["js"]);
    } finally {
      fs.rmSync(baseRoot, { recursive: true, force: true });
      fs.rmSync(taskRoot, { recursive: true, force: true });
    }
  });
});

describe("a report whose console capture is cut", () => {
  it("keeps the report failure identity", async () => {
    const baseRoot = makeTmp("gate-report-cut-base-");
    const taskRoot = makeTmp("gate-report-cut-task-");
    try {
      const pad =
        'i=0; while [ $i -lt 800 ]; do echo "noise line $i padding padding"; i=$((i+1)); done';
      const gate = {
        id: "js",
        command: `mkdir -p reports && cp ctrf.json reports/ctrf.json; ${pad}; exit 1`,
        format: { ctrf: "reports/ctrf.json" },
      };

      fs.writeFileSync(path.join(baseRoot, "ctrf.json"), ctrfWithFailures(1));
      const [base] = await runGates(runtimeWith(baseRoot, [gate]), baseRoot);
      expect(
        (base!.details as { captureDroppedBytes?: number }).captureDroppedBytes,
      ).toBeGreaterThan(0);
      expect(base!.details).toMatchObject({ findingSource: "report" });
      expect(base!.details).not.toHaveProperty("identityIncomplete");

      fs.writeFileSync(path.join(taskRoot, "ctrf.json"), ctrfWithFailures(1));
      const [task] = await runGates(runtimeWith(taskRoot, [gate]), taskRoot);
      expect(newGateFailures([task!], gateFailureIdentities(base!))).toEqual(
        [],
      );
    } finally {
      fs.rmSync(baseRoot, { recursive: true, force: true });
      fs.rmSync(taskRoot, { recursive: true, force: true });
    }
  });
});
