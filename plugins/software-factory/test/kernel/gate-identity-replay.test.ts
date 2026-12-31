import { describe, expect, it } from "bun:test";
import path from "node:path";
import type { CheckResult } from "../../src/core/checks/types.js";
import {
  checkBase,
  preexistingRed,
  recordedBaseGates,
} from "../../src/kernel/baseline.js";
import {
  concernIdentitiesForRecord,
  gateConcernIdentity,
} from "../../src/kernel/concern-dispositions.js";
import { cutPreexisting } from "../../src/kernel/cut-gates.js";
import type { GateIdentityLedger } from "../../src/kernel/gate-identity-ledger-types.js";
import { reconcileGateLedger } from "../../src/kernel/gate-identity-ledger-reconcile.js";
import { gateDefinition } from "../../src/kernel/gate-definition.js";
import { judgedGates } from "../../src/kernel/gate-tree.js";
import {
  capGateOutput,
  GATE_OUTPUT_CAP,
  gateFailureIdentities,
  newGateFailures,
} from "../../src/kernel/gates.js";
import {
  gateEvidenceLines,
  normaliseGateReports,
} from "../../src/kernel/gates-normalise.js";
import { script } from "./helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import {
  isIncompleteGateEvidence,
  UNIDENTIFIED_GATE_FAILURE,
} from "../../src/kernel/gate-predicates.js";
import { normaliseRoots } from "../../src/kernel/gate-evidence.js";

const BASE_ROOT = "/base/scratch/probe";
const TASK_ROOT = "/task/worktree";

function paddedLog(root: string, head = "error: shared failure"): string {
  const lines = [head];
  for (let i = 0; i < 160; i++)
    lines.push(`noise ${i}: cannot read ${root}/src/item-${i}.txt`);
  return lines.join("\n");
}

/** A check as the complete-evidence capture records one. */
function streamCheck(name: string, root: string, log: string): CheckResult {
  const capped = capGateOutput(log, [root]);
  const lines = gateEvidenceLines(capped.evidence);
  return {
    name,
    ok: false,
    summary: `exit 1${capped.truncated ? "; output truncated for display" : ""}`,
    output: capped.output,
    fingerprint: name,
    details: {
      roots: [root],
      findingSource: "log",
      ...(capped.truncated
        ? { outputTruncated: true, evidenceLines: lines }
        : {}),
    },
  };
}

/** A red record from before complete-evidence capture: tail only. */
function legacyCheck(name: string, output: string): CheckResult {
  return {
    name,
    ok: false,
    summary: "exit 1",
    output,
    fingerprint: name,
    details: { roots: ["/old/root"] },
  };
}

function ledgerEntry(fingerprint: string) {
  return {
    gate: "unit",
    fingerprint,
    state: "open" as const,
    owner: { kind: "baseline" as const, id: "base" },
    firstSeenAt: "2026-01-01T00:00:00.000Z",
    lastSeenAt: "2026-01-01T00:00:00.000Z",
    routeCount: 1,
    seenCount: 1,
  };
}

const EMPTY_CONTEXT = { tasks: [], holds: [], skips: [] };

describe("gate identity replay on the same evidence", () => {
  it("normalises both separator styles below a run root", () => {
    expect(normaliseRoots("cannot read C:\\wt\\src\\a.txt", ["C:\\wt"])).toBe(
      "cannot read <root>/src/a.txt",
    );
    expect(normaliseRoots("cannot read C:/wt/src/a.txt", ["C:\\wt"])).toBe(
      "cannot read <root>/src/a.txt",
    );
  });

  it("inherits across roots behind the display cut and blocks a new cause behind the same tail", () => {
    const base = streamCheck("shell", BASE_ROOT, paddedLog(BASE_ROOT));
    const task = streamCheck("shell", TASK_ROOT, paddedLog(TASK_ROOT));
    expect(base.summary).toContain("output truncated for display");
    expect(base.output.length).toBeLessThanOrEqual(GATE_OUTPUT_CAP);
    expect(task.output).toBe(base.output);

    const inherited = preexistingRed({
      commit: "base",
      ok: false,
      checks: [base],
    });
    expect(newGateFailures([task], inherited)).toEqual([]);
    expect(new Set(gateFailureIdentities(base))).toEqual(
      new Set(gateFailureIdentities(task)),
    );

    const changed = streamCheck(
      "shell",
      TASK_ROOT,
      paddedLog(TASK_ROOT, "error: changed cause ahead of the cut"),
    );
    expect(changed.output).toBe(task.output);
    expect(
      newGateFailures([changed], inherited).map((check) => check.name),
    ).toEqual(["shell"]);
  });

  it("serves cut comparisons the same complete evidence", () => {
    const base = streamCheck("shell", BASE_ROOT, paddedLog(BASE_ROOT));
    const task = streamCheck("shell", TASK_ROOT, paddedLog(TASK_ROOT));
    const cut = script(1, {
      step: "cut-gates",
      slug: "alpha",
      tree: "tree-1",
      ok: false,
      checks: [base],
    });
    const inherited = cutPreexisting([cut], "alpha");
    expect(inherited.size).toBeGreaterThan(0);
    expect(newGateFailures([task], inherited)).toEqual([]);
    const changed = streamCheck(
      "shell",
      TASK_ROOT,
      paddedLog(TASK_ROOT, "error: changed cause"),
    );
    expect(
      newGateFailures([changed], inherited).map((check) => check.name),
    ).toEqual(["shell"]);
  });

  it("treats legacy stream-only reds as incomplete and rejects their tail as identity", () => {
    const base = streamCheck("shell", BASE_ROOT, paddedLog(BASE_ROOT));
    const task = streamCheck("shell", TASK_ROOT, paddedLog(TASK_ROOT));
    const legacy = legacyCheck("shell", task.output);
    expect(isIncompleteGateEvidence(legacy)).toBe(true);
    expect(isIncompleteGateEvidence(base)).toBe(false);
    expect(
      isIncompleteGateEvidence(legacyCheck("shell", "error: short old tail")),
    ).toBe(true);
    expect(
      isIncompleteGateEvidence({
        ...legacy,
        summary: "exit 1; output truncated for display",
        details: { roots: ["/old/root"], outputTruncated: true },
      }),
    ).toBe(true);

    const inherited = preexistingRed({
      commit: "base",
      ok: false,
      checks: [legacy],
    });
    expect(inherited.size).toBe(0);
    expect(
      newGateFailures([legacy], new Set()).map((check) => check.name),
    ).toEqual(["shell"]);
    // Even a tail-matching preexisting set cannot inherit an incomplete red.
    const tailIdentity = new Set(gateFailureIdentities(legacy));
    expect(tailIdentity.size).toBeGreaterThan(0);
    expect(newGateFailures([legacy], tailIdentity)).toHaveLength(1);
  });

  it("rechecks tree verdicts carrying incomplete evidence instead of reusing them", () => {
    const gate = { id: "unit", command: "unit" };
    const definition = gateDefinition(gate);
    const withDefinition = (check: CheckResult): CheckResult => ({
      ...check,
      details: {
        ...(typeof check.details === "object" && check.details !== null
          ? (check.details as Record<string, unknown>)
          : {}),
        gateDefinition: definition,
      },
    });

    const legacy = withDefinition(legacyCheck("unit", "error: old line"));
    const incompleteRecord = script(2, {
      step: "checks",
      slug: "alpha",
      tree: "tree-legacy",
      ok: false,
      checks: [legacy],
    });
    expect(
      judgedGates([gate], [incompleteRecord], "tree-legacy", { reuse: "any" }),
    ).toEqual([]);

    const complete = withDefinition(
      streamCheck("unit", BASE_ROOT, paddedLog(BASE_ROOT)),
    );
    const completeRecord = script(3, {
      step: "checks",
      slug: "alpha",
      tree: "tree-complete",
      ok: false,
      checks: [complete],
    });
    expect(
      judgedGates([gate], [completeRecord], "tree-complete", {
        reuse: "any",
      })[0]?.reusedFrom,
    ).toBe(completeRecord);
  });

  it("re-runs a legacy baseline record instead of inheriting its display tail", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "legacy", command: "echo red; exit 1" }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const commit = repo.git(["rev-parse", "HEAD"]).stdout.trim();
      await runtime.store.appendRecord(
        {
          iteration: 0,
          step: "baseline",
          round: 1,
          actor: "script",
          base: commit,
          startedAt: new Date(0).toISOString(),
        },
        {
          ok: false,
          checks: [legacyCheck("legacy", "red")],
          wallMs: 1,
        },
      );
      const warn = console.warn;
      console.warn = () => {};
      let result: Awaited<ReturnType<typeof checkBase>>;
      try {
        result = await checkBase(
          runtime.configs,
          runtime.store,
          repo.dir,
          "main",
          commit,
        );
      } finally {
        console.warn = warn;
      }
      expect(result.fresh).toBe(true);
      // A host with an unusable shell scratch records infra and leaves the
      // legacy baseline record untouched; still proves it was re-gated.
      if (!result.infra) {
        const recorded = recordedBaseGates(await runtime.store.listRecords())!;
        expect(recorded.checks[0]?.details).toMatchObject({
          findingSource: "log",
        });
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("keeps ledger owners open while base or cut evidence is incomplete", () => {
    const legacy = legacyCheck("unit", "error: partial tail");
    const baseRecord = script(1, {
      step: "baseline",
      base: "base",
      ok: false,
      checks: [legacy],
    });
    const ledger: GateIdentityLedger = {
      version: 1,
      entries: [ledgerEntry("fingerprint-in-lost-region")],
    };
    const kept = reconcileGateLedger(ledger, {
      ...EMPTY_CONTEXT,
      records: [baseRecord],
    });
    expect(kept.entries[0]?.state).toBe("open");

    const complete = streamCheck("unit", BASE_ROOT, "error: different failure");
    const fixedBase = script(2, {
      step: "baseline",
      base: "base",
      ok: false,
      checks: [complete],
    });
    const resolved = reconcileGateLedger(ledger, {
      ...EMPTY_CONTEXT,
      records: [fixedBase],
    });
    expect(resolved.entries[0]?.state).toBe("resolved");

    const cutIncomplete = script(3, {
      step: "cut-gates",
      slug: "alpha",
      tree: "tree-1",
      ok: false,
      checks: [legacy],
    });
    const cutKept = reconcileGateLedger(ledger, {
      ...EMPTY_CONTEXT,
      records: [cutIncomplete, fixedBase],
    });
    expect(cutKept.entries[0]?.state).toBe("open");
  });

  it("keys an incomplete gate concern at the gate, not on partial lines", () => {
    const legacy = legacyCheck("unit", "error: partial tail");
    const concern = {
      kind: "risk" as const,
      text: "slow gate unit is red",
      evidence: "unit",
    };
    const record = script(4, {
      step: "tester",
      slug: "alpha",
      ok: false,
      checks: [legacy],
      outcome: {
        status: "done",
        summary: "slow gate unit is red",
        concerns: [concern],
        forward: [],
      },
    });
    expect(
      concernIdentitiesForRecord(record, record.outcome!.concerns![0]!),
    ).toEqual([gateConcernIdentity("unit", UNIDENTIFIED_GATE_FAILURE)]);
  });

  it("fingerprints report findings relative to their gate root", async () => {
    const rootA = path.resolve("gate-root-a");
    const rootB = path.resolve("gate-root-b");
    const gate = { id: "js", command: "true", format: { ctrf: "ctrf.json" } };
    const ctrfFor = (root: string) =>
      JSON.stringify({
        reportFormat: "CTRF",
        specVersion: "0.3.0",
        reportId: "00000000-0000-4000-8000-000000000099",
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
              name: "adds",
              status: "failed",
              duration: 1,
              filePath: path.join(root, "src", "sum.test.ts"),
              message: "expected 2",
            },
          ],
        },
      });
    const a = await normaliseGateReports(
      gate,
      { exitCode: 1, log: "", ctrf: ctrfFor(rootA) },
      rootA,
    );
    const b = await normaliseGateReports(
      gate,
      { exitCode: 1, log: "", ctrf: ctrfFor(rootB) },
      rootB,
    );
    expect(a.findings[0]?.file).toBe("src/sum.test.ts");
    expect(b.findings[0]?.fingerprint).toBe(a.findings[0]?.fingerprint);

    const junitFor = (root: string) => `<testsuites>
  <testsuite name="suite" file="${path.join(root, "test", "a.test.ts")}" failures="1">
    <testcase classname="suite" name="case" file="${path.join(root, "test", "a.test.ts")}">
      <failure message="boom">stack</failure>
    </testcase>
  </testsuite>
</testsuites>`;
    const ja = await normaliseGateReports(
      gate,
      { exitCode: 1, log: "", junit: junitFor(rootA) },
      rootA,
    );
    const jb = await normaliseGateReports(
      gate,
      { exitCode: 1, log: "", junit: junitFor(rootB) },
      rootB,
    );
    expect(ja.findings[0]?.file).toBe("test/a.test.ts");
    expect(jb.findings[0]?.fingerprint).toBe(ja.findings[0]?.fingerprint);
  });
});
