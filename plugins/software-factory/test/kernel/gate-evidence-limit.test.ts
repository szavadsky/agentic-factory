import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import type { CheckResult } from "../../src/core/checks/types.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { preexistingRed } from "../../src/kernel/baseline.js";
import {
  GATE_OUTPUT_CAP,
  capGateOutput,
  gateFailureIdentities,
  gateSignatures,
  newGateFailures,
  runGates,
} from "../../src/kernel/gates.js";
import { gateEvidenceLines } from "../../src/kernel/gates-normalise.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeWith } from "./helpers.js";

/** A shell loop that pads one gate log past the display cap with distinct lines. */
function padGateLog(lines: number): string {
  return `i=0; while [ $i -lt ${lines} ]; do echo "noise line $i padding padding"; i=$((i+1)); done`;
}

function longLogCommand(extra: string): string {
  const head = extra
    ? `echo 'error: early failure'; echo ${shellQuote(extra)};`
    : "echo 'error: early failure';";
  return `${head} ${padGateLog(300)}; exit 1`;
}

function testDeclaredFindingPastDisplayCut() {
  it("keeps an early declared finding past the display cut", async () => {
    const root = makeTmp("gate-early-regex-");
    try {
      const gate = {
        id: "cargo-gate",
        command: `echo 'test tests::early ... FAILED'; ${padGateLog(300)}; exit 101`,
        format: {
          regex: [
            {
              pattern: "^test (?<rule>\\S+) \\.\\.\\. FAILED$",
              tool: "cargo",
            },
          ],
        },
      };
      const [run] = await runGates(runtimeWith(root, [gate]), root);
      expect(run!.output).not.toContain("tests::early");
      expect(run!.output.length).toBeLessThanOrEqual(GATE_OUTPUT_CAP);
      expect(run!.summary).toBe("exit 101; output truncated for display");
      expect(run!.details).toMatchObject({
        outputTruncated: true,
        findings: [
          {
            check: "cargo-gate",
            tool: "cargo",
            rule: "tests::early",
            severity: "error",
          },
        ],
      });
      expect(
        Array.isArray(
          (run!.details as { evidenceLines?: unknown }).evidenceLines,
        ),
      ).toBe(true);
      expect([...gateSignatures(run!)]).toEqual(["cargo-gate > tests::early"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function testIdentityFromCompleteLog() {
  it("keeps identity lines from the complete log, not the displayed tail", async () => {
    const baseRoot = makeTmp("gate-long-base-");
    const taskRoot = makeTmp("gate-long-task-");
    try {
      const gate = (extra: string) => ({
        id: "shell",
        command: longLogCommand(extra),
      });
      const [base] = await runGates(
        runtimeWith(baseRoot, [gate("")]),
        baseRoot,
      );
      expect([...gateSignatures(base!)]).toContain(
        "line: error: early failure",
      );

      const [extra] = await runGates(
        runtimeWith(taskRoot, [gate("error: brand new at head")]),
        taskRoot,
      );
      expect(extra!.output).not.toContain("brand new at head");
      expect(extra!.details).toMatchObject({ outputTruncated: true });
      expect(
        Array.isArray(
          (extra!.details as { evidenceLines?: unknown }).evidenceLines,
        ),
      ).toBe(true);
      expect([...gateSignatures(extra!)]).toContain(
        "line: error: brand new at head",
      );
    } finally {
      fs.rmSync(baseRoot, { recursive: true, force: true });
      fs.rmSync(taskRoot, { recursive: true, force: true });
    }
  });

  it("charges a new head line from evidence beyond the display tail", () => {
    const tail = "noise line 299 padding padding";
    const check = (lines: string[]): CheckResult => ({
      name: "shell",
      ok: false,
      summary: "exit 1",
      output: tail,
      fingerprint: "shell",
      details: {
        roots: ["/task"],
        findingSource: "log",
        outputTruncated: true,
        evidenceLines: lines,
      },
    });
    const preexisting = gateFailureIdentities(
      check(["error: early failure", tail]),
    );
    expect(
      newGateFailures([check(["error: early failure", tail])], preexisting),
    ).toEqual([]);
    expect(
      newGateFailures(
        [check(["error: early failure", "error: brand new at head", tail])],
        preexisting,
      ).map((failing) => failing.name),
    ).toEqual(["shell"]);
  });

  it("inherits a coloured failure path across roots", () => {
    const rawFor = (root: string) =>
      [
        `\u001b[31m${root}/src/z.ts\u001b[0m: error: check failed`,
        ...Array.from(
          { length: 300 },
          (_, i) => `noise line ${i} padding padding`,
        ),
      ].join("\n");
    const baseRoot = "/base/wt";
    const taskRoot = "/task/wt";
    const base = capGateOutput(rawFor(baseRoot), [baseRoot]);
    const task = capGateOutput(rawFor(taskRoot), [taskRoot]);
    expect(base.truncated).toBe(true);
    expect(task.truncated).toBe(true);
    const baseLines = gateEvidenceLines(base.evidence);
    const taskLines = gateEvidenceLines(task.evidence);
    expect(baseLines[0]).toBe("<root>/src/z.ts: error: check failed");
    expect(taskLines).toEqual(baseLines);

    const checkFor = (capped: typeof base, root: string): CheckResult => ({
      name: "shell",
      ok: false,
      summary: "exit 1; output truncated for display",
      output: capped.output,
      fingerprint: "shell",
      details: {
        roots: [root],
        findingSource: "log",
        outputTruncated: true,
        evidenceLines: gateEvidenceLines(capped.evidence),
      },
    });
    const preexisting = gateFailureIdentities(checkFor(base, baseRoot));
    expect(newGateFailures([checkFor(task, taskRoot)], preexisting)).toEqual(
      [],
    );
  });
}

function testDeclaredFindingSurvivesCaptureLoss() {
  it("keeps an early declared finding when the capture loses the middle", async () => {
    const root = makeTmp("gate-capture-regex-");
    try {
      const gate = {
        id: "cargo-gate",
        command: `echo 'test tests::early ... FAILED'; ${padGateLog(800)}; exit 101`,
        format: {
          regex: [
            {
              pattern: "^test (?<rule>\\S+) \\.\\.\\. FAILED$",
              tool: "cargo",
            },
          ],
        },
      };
      const [run] = await runGates(runtimeWith(root, [gate]), root);
      expect(run!.output).not.toContain("tests::early");
      expect(run!.details).toMatchObject({
        findings: [{ tool: "cargo", rule: "tests::early", severity: "error" }],
      });
      const details = run!.details as Record<string, unknown>;
      expect(details.captureDroppedBytes).toBeGreaterThan(0);
      expect(details.identityIncomplete).toBe(true);
      expect(run!.summary).toContain("output truncated at capture");
      expect([...gateSignatures(run!)]).toEqual(["cargo-gate > tests::early"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function testCaptureLossIsNotSilence() {
  it("marks capture loss instead of reading it as silence", async () => {
    const root = makeTmp("gate-capture-loss-");
    try {
      const gate = {
        id: "script-huge",
        command: `${padGateLog(800)}; exit 1`,
      };
      const [run] = await runGates(runtimeWith(root, [gate]), root);
      expect(run!.output.length).toBeLessThanOrEqual(GATE_OUTPUT_CAP);
      expect(run!.summary).toContain("output truncated at capture");
      expect(run!.details).toMatchObject({ outputTruncated: true });
      const details = run!.details as Record<string, unknown>;
      expect(details.captureDroppedBytes).toBeGreaterThan(0);
      expect(details.identityIncomplete).toBe(true);
      expect(details).not.toHaveProperty("evidenceLines");
      expect(
        newGateFailures([run!], new Set()).map((check) => check.name),
      ).toEqual(["script-huge"]);
      expect(
        preexistingRed({ commit: "c", ok: false, checks: [run!] }).size,
      ).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

describe("gate evidence past the display cut", () => {
  testDeclaredFindingPastDisplayCut();
  testIdentityFromCompleteLog();
  testDeclaredFindingSurvivesCaptureLoss();
  testCaptureLossIsNotSilence();
});
