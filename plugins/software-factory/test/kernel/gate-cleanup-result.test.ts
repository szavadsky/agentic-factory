import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { CheckResult } from "../../src/core/checks/types.js";
import { hostOs } from "../../src/core/os/index.js";
import { reapGateProcesses } from "../../src/core/seam-processes.js";
import {
  judgedTaskChecks,
  judgedTesterChecks,
} from "../../src/kernel/gate-tree.js";
import {
  attributedFailures,
  isInfraCheck,
  newGateFailures,
  runDeclaredGate,
} from "../../src/kernel/gates.js";
import { judgedChecks } from "../../src/kernel/integrate/merge.js";
import { finishChecks } from "../../src/kernel/record.js";
import type { RecordEnd, StepRecord } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";

const healthy = { shellScratchProblems: () => [] };

const JUNIT_PASS =
  '<testsuites><testsuite name="a" tests="1"><testcase classname="a" name="ok"/></testsuite></testsuites>';
const SARIF_WARNING = JSON.stringify({
  version: "2.1.0",
  runs: [
    {
      tool: { driver: { name: "eslint", rules: [{ id: "no-console" }] } },
      results: [
        {
          ruleId: "no-console",
          level: "warning",
          message: { text: "unexpected console statement" },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: "src/a.ts" },
                region: { startLine: 3 },
              },
            },
          ],
        },
      ],
    },
  ],
});
const CTRF_FAIL = JSON.stringify({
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
const FLAKE_RECORD = JSON.stringify([
  { file: "src/a.test.ts", test: "retried", wall: 1.5, load: 2 },
]);

/** Quotes one literal for `sh -c` so fixture content cannot form a shell word. */
function shellQuote(text: string): string {
  return "'" + text.replaceAll("'", "'\\''") + "'";
}

/** Declared report directories must exist before the shell writes the report fixtures. */
function prepareGateReports(root: string): void {
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
}

const PASS_GATE = {
  id: "warn",
  command:
    `printf '%s' ${shellQuote(SARIF_WARNING)} > reports/sarif.json && ` +
    `printf '%s' ${shellQuote(JUNIT_PASS)} > "$FACTORY_JUNIT_PATH" && ` +
    `printf '%s' ${shellQuote(FLAKE_RECORD)} > "$FACTORY_FLAKE_PATH" && ` +
    `printf 'gate output marker\\n'`,
  format: { sarif: "reports/sarif.json", junit: "reports/junit.xml" },
};

const FAIL_GATE = {
  id: "unit",
  command:
    `printf '%s' ${shellQuote(CTRF_FAIL)} > reports/ctrf.json && ` +
    `printf '%s' ${shellQuote(JUNIT_PASS)} > "$FACTORY_JUNIT_PATH" && ` +
    `printf '%s' ${shellQuote(FLAKE_RECORD)} > "$FACTORY_FLAKE_PATH" && ` +
    `printf 'red output marker\\n' && exit 1`,
  format: { ctrf: "reports/ctrf.json", junit: "reports/junit.xml" },
};

async function runWithFailedSettlement<T>(run: () => Promise<T>): Promise<T> {
  const processTable = spyOn(hostOs(), "processes").mockReturnValue(undefined);
  try {
    return await run();
  } finally {
    processTable.mockRestore();
  }
}

async function finishCheckRecord(check: CheckResult): Promise<RecordEnd> {
  let ended: RecordEnd | undefined;
  const turn = {
    meta: { startedAt: new Date().toISOString() },
    finish: async (end: RecordEnd): Promise<StepRecord> => {
      ended = end;
      return { seq: 1 } as unknown as StepRecord;
    },
  };
  await finishChecks(turn, [check], {
    tree: "tree-cleanup",
    preexisting: new Set(),
  });
  if (ended === undefined) throw new Error("checks record did not finish");
  return ended;
}

function checksRecord(check: CheckResult, step = "checks"): StepRecord {
  return {
    seq: 7,
    iteration: 1,
    slug: "a",
    step,
    round: 1,
    actor: "script",
    endedAt: "2026-12-14T00:00:00.000Z",
    ok: true,
    tree: "tree-cleanup",
    checks: [check],
  } as unknown as StepRecord;
}

describe("a gate command whose seam settlement read fails", () => {
  it("keeps a passing command's verdict, evidence and distinct cleanup infra cause", async () => {
    const root = makeTmp("gate-cleanup-pass-");
    prepareGateReports(root);
    try {
      const clean = await runDeclaredGate(
        root,
        PASS_GATE,
        undefined,
        undefined,
        undefined,
        healthy,
      );
      const dirty = await runWithFailedSettlement(() =>
        runDeclaredGate(
          root,
          PASS_GATE,
          undefined,
          undefined,
          undefined,
          healthy,
        ),
      );

      expect(clean.check.ok).toBe(true);
      expect(dirty.res.code).toBe(0);
      expect(dirty.check.ok).toBe(true);
      expect(dirty.check.summary).toBe(clean.check.summary);
      expect(dirty.check.output).toBe(clean.check.output);
      expect(dirty.check.output).toContain("gate output marker");
      expect(dirty.check.fingerprint).toBe(clean.check.fingerprint);
      expect(dirty.check.flaky).toEqual(["src/a.test.ts > retried"]);
      const cleanDetails = clean.check.details as Record<string, unknown>;
      const dirtyDetails = dirty.check.details as Record<string, unknown>;
      expect(Array.isArray(cleanDetails.findings)).toBe(true);
      expect((cleanDetails.findings as unknown[]).length).toBeGreaterThan(0);
      expect(dirtyDetails.findings).toEqual(cleanDetails.findings);
      expect(cleanDetails).not.toHaveProperty("cleanup");
      expect(cleanDetails).not.toHaveProperty("kind");
      expect(dirtyDetails.kind).toBe("infra");
      expect(dirtyDetails.cause).toContain("seam cleanup unresolved");
      expect(dirtyDetails.cleanup).toMatchObject({
        kind: "infra",
        cause: expect.stringContaining("seam cleanup unresolved"),
      });
      expect(isInfraCheck(dirty.check)).toBe(true);
    } finally {
      await reapGateProcesses(root);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("keeps a failing command's verdict, evidence and distinct cleanup infra cause", async () => {
    const root = makeTmp("gate-cleanup-fail-");
    prepareGateReports(root);
    try {
      const clean = await runDeclaredGate(
        root,
        FAIL_GATE,
        undefined,
        undefined,
        undefined,
        healthy,
      );
      const dirty = await runWithFailedSettlement(() =>
        runDeclaredGate(
          root,
          FAIL_GATE,
          undefined,
          undefined,
          undefined,
          healthy,
        ),
      );

      expect(clean.check.ok).toBe(false);
      expect(dirty.res.code).toBe(1);
      expect(dirty.check.ok).toBe(false);
      expect(dirty.check.summary).toBe(clean.check.summary);
      expect(dirty.check.summary).toBe(
        "1 failing: src/sum.test.ts > subtracts",
      );
      expect(dirty.check.output).toBe(clean.check.output);
      expect(dirty.check.output).toContain("red output marker");
      expect(dirty.check.fingerprint).toBe(clean.check.fingerprint);
      expect(dirty.check.flaky).toEqual(["src/a.test.ts > retried"]);
      const cleanDetails = clean.check.details as Record<string, unknown>;
      const dirtyDetails = dirty.check.details as Record<string, unknown>;
      expect(Array.isArray(cleanDetails.findings)).toBe(true);
      expect((cleanDetails.findings as unknown[]).length).toBeGreaterThan(0);
      expect(dirtyDetails.findings).toEqual(cleanDetails.findings);
      expect(cleanDetails).not.toHaveProperty("cleanup");
      expect(cleanDetails).not.toHaveProperty("kind");
      expect(dirtyDetails.kind).toBe("infra");
      expect(dirtyDetails.cause).toContain("seam cleanup unresolved");
      expect(dirtyDetails.cleanup).toMatchObject({
        kind: "infra",
        cause: expect.stringContaining("seam cleanup unresolved"),
      });
      expect(isInfraCheck(dirty.check)).toBe(true);
    } finally {
      await reapGateProcesses(root);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("keeps a preflight start failure a start failure even when the process table is unreadable", async () => {
    const root = makeTmp("gate-cleanup-start-");
    const message =
      "Git shell /tmp resolves to C:\\sibling\\.cache\\gate, which is missing; operator: restore Git for Windows /tmp (usertemp) to C:\\Users\\op\\Temp and re-run";
    try {
      const { res, check } = await runWithFailedSettlement(() =>
        runDeclaredGate(
          root,
          { id: "scratch", command: "printf ran > marker.txt" },
          undefined,
          undefined,
          undefined,
          { shellScratchProblems: () => [message] },
        ),
      );

      expect(res.code).toBe(126);
      expect(check.ok).toBe(false);
      expect(check.summary).toBe("exit 126");
      expect(isInfraCheck(check)).toBe(true);
      expect(check.details).toMatchObject({ kind: "infra", cause: message });
      expect(check.details as Record<string, unknown>).not.toHaveProperty(
        "cleanup",
      );
      expect(fs.existsSync(path.join(root, "marker.txt"))).toBe(false);
    } finally {
      await reapGateProcesses(root);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps an exit-127 start failure distinct from the cleanup cause", async () => {
    const root = makeTmp("gate-cleanup-missing-");
    try {
      const { res, check } = await runWithFailedSettlement(() =>
        runDeclaredGate(
          root,
          { id: "py", command: "definitely-not-a-command-in-the-path" },
          undefined,
          undefined,
          undefined,
          healthy,
        ),
      );

      expect(res.code).toBe(127);
      expect(check.ok).toBe(false);
      expect(check.summary).toBe("exit 127");
      expect(isInfraCheck(check)).toBe(true);
      const details = check.details as Record<string, unknown>;
      expect(details.kind).toBe("infra");
      expect(String(details.cause)).not.toContain("seam cleanup unresolved");
      expect(details.cleanup).toMatchObject({
        kind: "infra",
        cause: expect.stringContaining("seam cleanup unresolved"),
      });
    } finally {
      await reapGateProcesses(root);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("neither verdict clears the gate or seeds task, merge or tester reuse while cleanup is unresolved", async () => {
    const root = makeTmp("gate-cleanup-reuse-");
    prepareGateReports(root);
    try {
      const [pass, fail] = await runWithFailedSettlement(async () => [
        await runDeclaredGate(
          root,
          PASS_GATE,
          undefined,
          undefined,
          undefined,
          healthy,
        ),
        await runDeclaredGate(
          root,
          FAIL_GATE,
          undefined,
          undefined,
          undefined,
          healthy,
        ),
      ]);

      for (const run of [pass!, fail!]) {
        const ended = await finishCheckRecord(run.check);
        expect(ended.ok).toBe(false);
        expect(ended.checks).toEqual([run.check]);

        const record = checksRecord(run.check);
        expect(
          judgedTaskChecks([record], "a", "tree-cleanup", new Set()),
        ).toBeUndefined();
        expect(
          judgedChecks([record], "a", "tree-cleanup", new Set()),
        ).toBeUndefined();
        expect(
          judgedTesterChecks(
            [checksRecord(run.check, "tester")],
            "tree-cleanup",
            new Set([run.check.name]),
          ),
        ).toBeUndefined();

        const charged = attributedFailures([run.check]);
        expect(charged).toEqual([run.check]);
        expect(charged.every(isInfraCheck)).toBe(true);
        expect(newGateFailures([run.check], new Set())).toEqual([run.check]);
      }
    } finally {
      await reapGateProcesses(root);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
