import { describe, expect, it } from "bun:test";
import path from "node:path";
import { makeFinding } from "../../src/core/checks/findings.js";
import type { CheckResult } from "../../src/core/checks/types.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  type BaseGateState,
  formatBaseGates,
  preexistingRed,
} from "../../src/kernel/baseline.js";
import {
  type ContextPackInput,
  renderContextPack,
} from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { DEFAULT_FLOWS } from "../../src/kernel/derive-task.js";
import { promptVars } from "../../src/kernel/flow-context-vars.js";
import { gateSignatures, newGateFailures } from "../../src/kernel/gates.js";
import { finishChecks, startChecks } from "../../src/kernel/record.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { StepRecord, TaskState } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  checksRecord,
  promptVarsRuntime,
  rec,
  script,
  task,
} from "./helpers.js";

/**
 * A red check as `runGates` records a report. Each entry is the report's stable
 * test id and, when it differs, the label it currently prints.
 */
function reportCheck(
  name: string,
  failures: [identity: string, rule?: string][],
): CheckResult {
  const findings = failures.map(([identity, rule]) =>
    makeFinding(
      {
        check: name,
        tool: "vitest",
        file: "src/a.test.ts",
        rule: rule ?? identity,
        severity: "error",
        message: "expected 1",
      },
      identity,
    ),
  );
  return {
    name,
    ok: false,
    summary: `${findings.length} failing: ${findings.map((finding) => finding.rule).join(", ")}`,
    output: "",
    fingerprint: `fp-${name}`,
    details: { findings, findingSource: "report" },
  };
}

/** A red check as the finding model records a SARIF result: no stable test id. */
function sarifCheck(name: string, line: number): CheckResult {
  const finding = makeFinding({
    check: name,
    tool: "eslint",
    file: "src/a.ts",
    line,
    rule: "no-unused-vars",
    severity: "error",
    message: "'x' is assigned but never used",
  });
  return {
    name,
    ok: false,
    summary: `1 failing: src/a.ts > no-unused-vars`,
    output: "",
    fingerprint: `fp-${name}`,
    details: { findings: [finding], findingSource: "report" },
  };
}

function base(checks: CheckResult[]): BaseGateState {
  return { commit: "base", ok: false, checks };
}

/** The base run the fingerprint checks are matched against. */
const BASE_CHECKS = [reportCheck("js", [["test-adds", "adds"]])];

function registerFingerprintIdentity(): void {
  it("inherits a base fingerprint whose report label drifted", () => {
    const inherited = preexistingRed(base(BASE_CHECKS));
    const renamed = reportCheck("js", [["test-adds", "adds after the rename"]]);
    // The ad-hoc signatures differ; only the finding fingerprint matches.
    expect([...gateSignatures(renamed)]).not.toEqual([
      ...gateSignatures(BASE_CHECKS[0]!),
    ]);
    expect(newGateFailures([renamed], inherited)).toEqual([]);
  });

  it("fails a fingerprint the base did not record", () => {
    const inherited = preexistingRed(base(BASE_CHECKS));
    const current = reportCheck("js", [["test-subtracts", "adds"]]);
    expect(newGateFailures([current], inherited).map((c) => c.name)).toEqual([
      "js",
    ]);
  });

  it("fails the same report finding when its line moved", () => {
    // No stable test id: the model's fingerprint includes the line, so a result
    // that moved below inserted code is a new identity, not the base's failure.
    const inherited = preexistingRed(base([sarifCheck("lint", 7)]));
    const moved = sarifCheck("lint", 9);
    expect(gateSignatures(moved)).toEqual(
      gateSignatures(sarifCheck("lint", 7)),
    );
    expect(newGateFailures([moved], inherited).map((c) => c.name)).toEqual([
      "lint",
    ]);
  });
}

function registerFingerprintEdges(): void {
  it("keeps a new fingerprint beside its inherited sibling the task's own", () => {
    const inherited = preexistingRed(base(BASE_CHECKS));
    const current = reportCheck("js", [
      ["test-adds", "adds"],
      ["test-subtracts", "subtracts"],
    ]);
    expect(newGateFailures([current], inherited).map((c) => c.name)).toEqual([
      "js",
    ]);
  });

  it("keeps a console finding on the output reader, not on a fingerprint", () => {
    // A `log` finding repeats the console text, whose line and message drift;
    // it must not become a write-once identity just because it has a fingerprint.
    const output = "reason X: base-broken.txt";
    const inherited = preexistingRed(
      base([{ ...reportCheck("package", []), output }]),
    );
    const sameRed: CheckResult = {
      ...reportCheck("package", []),
      output,
      details: {
        findingSource: "log",
        findings: [
          makeFinding({
            check: "package",
            tool: "log",
            file: "base-broken.txt",
            severity: "error",
            message: "reason X",
          }),
        ],
      },
    };
    expect(newGateFailures([sameRed], inherited)).toEqual([]);
  });
}

describe("pre-existing is matched against the base by fingerprint", () => {
  registerFingerprintIdentity();

  registerFingerprintEdges();
});

/** Closes a real checks record over `checks`, matched against `base`. */
async function stampedRun(
  baseState: BaseGateState,
  checks: CheckResult[],
): Promise<StepRecord> {
  const root = makeTmp("factory-stamp-");
  const store = createFolderStore(path.join(root, "goal"), undefined, {});
  try {
    await store.ensureLayout();
    const gate = await startChecks(store, {
      iteration: 1,
      slug: "a",
      round: 1,
    });
    return await finishChecks(gate, checks, {
      preexisting: preexistingRed(baseState),
    });
  } finally {
    removeTreeSync(root);
  }
}

describe("the pre-existing mark reaches the checks", () => {
  // This test spawns/fs under Windows gate load: measured 5013ms against
  // bun's 5s default in a solo run. The other tests here are synchronous
  // pure logic and need no timeout.
  it("stamps the base fingerprint inherited and the new one the task's", async () => {
    const done = await stampedRun(base(BASE_CHECKS), [
      reportCheck("js", [["test-adds", "adds after the rename"]]),
      reportCheck("lint", [["test-lint", "lint rule"]]),
    ]);
    expect(done.ok).toBe(false);
    expect(
      (done.checks ?? []).map((entry) => [entry.name, entry.attribution]),
    ).toEqual([
      ["js", "inherited"],
      ["lint", "new"],
    ]);
  });
});

describe("the pre-existing mark reaches the reviewer's input", () => {
  it("names the base finding and withholds an inherited red from the fix ask", () => {
    const records = [
      script(1, {
        step: "baseline",
        ok: false,
        base: "c0",
        checks: BASE_CHECKS,
      }),
      rec(2, {
        step: "implement",
        round: 1,
        tree: "tree-1",
        commit: "c1",
        base: "c0",
        startedAt: new Date(2).toISOString(),
        outcome: {
          ending: { ending: "integrate" },
          summary: "implemented",
          concerns: [],
          forward: [],
        },
      }),
      checksRecord(3, [
        reportCheck("js", [["test-adds", "adds after the rename"]]),
        reportCheck("lint", [["test-lint", "lint rule"]]),
      ]),
    ];
    const vars = promptVars(
      promptVarsRuntime(),
      task("a"),
      "/worktree",
      records,
      1,
      DEFAULT_FLOWS["implement-review"]!,
      undefined,
      "implement",
    );
    expect(vars.base_gates).toContain(
      "base c0 was red before any task (pre-existing)",
    );
    expect(vars.base_gates).toContain("### js: 1 failing: adds");
    expect(vars.base_gates).not.toContain("### lint");
    expect(vars.findings).toContain("### lint: 1 failing: lint rule");
    expect(vars.findings).not.toContain("### js");
  });
});

/** A pack input with only the base gates set; every other section renders empty. */
function packInput(baseGates: BaseGateState): ContextPackInput {
  const tasks = [task("a")];
  return {
    goal: "demo",
    iteration: 1,
    intentPath: "/goal/intent.md",
    planPath: "/goal/plan.md",
    checkout: "/wt/demo",
    integrationBranch: "factory/demo",
    headHash: "abcdef1234567890",
    tasksDir: "/goal/tasks",
    dataPath: "/goal/iterations/1/context-data.json",
    tasks,
    state: derive(tasks, []),
    steers: [],
    setup: [],
    gates: [],
    baseGates,
    forwarded: [],
    debts: [],
  };
}

describe("the pre-existing mark reaches the pack", () => {
  it("lists the base finding and not the task's new one", () => {
    const recorded = {
      ...base(BASE_CHECKS),
      commit: "abcdef1234567890",
    };
    const pack = renderContextPack(packInput(recorded));
    expect(pack).toContain("- base abcdef1234: 1 pre-existing failure");
    expect(pack).toContain(
      "- full: /goal/iterations/1/context-data.json (#baseGates)",
    );
    expect(pack).not.toContain("js: 1 failing");
    expect(pack).not.toContain("lint");
    // The reviewer's input renders the same base record, findings and output.
    expect(formatBaseGates(recorded)).toContain("### js: 1 failing: adds");
  });
});

describe("mixed gate handoff", () => {
  it("settler-granted gate-fix findings name the charged difference in a mixed gate", () => {
    const inherited: CheckResult = {
      name: "unit",
      ok: false,
      summary: "exit 1",
      output: "pre-existing boom",
      fingerprint: "unit:pre-existing boom",
      details: { findingSource: "log" },
    };
    const records = [
      script(1, {
        step: "baseline",
        ok: false,
        base: "trustedcommit",
        checks: [inherited],
      }),
      checksRecord(2, [
        {
          ...inherited,
          output: "pre-existing boom\nbrand-new-failure-line",
          attribution: "new",
        },
      ]),
      rec(3, {
        step: "stopped-task-settler",
        outcome: {
          ending: { ending: "integrate" },
          summary: "the new failure belongs to the task",
          verdict: "changes",
          findings: ["fix brand-new-failure-line"],
          concerns: [],
          forward: [],
        },
      }),
    ];
    const vars = promptVars(
      promptVarsRuntime(),
      task("a"),
      "/worktree",
      records,
      1,
      DEFAULT_FLOWS["implement-review"]!,
      { gateFix: true } as unknown as TaskState,
      "implement",
    );
    // The settler-granted gate fix keeps its ask and the charged gate
    // output, and names the new line instead of a whole-gate bypass.
    expect(vars.findings).toContain("1. fix brand-new-failure-line");
    expect(vars.findings).toContain("brand-new-failure-line");
    expect(vars.findings).toMatch(/charged/i);
    expect(vars.findings).toContain("trusted baseline trustedcom");
    expect(vars.findings).not.toContain("inherited red bypassed");
  });

  it("cut-mixed legacy gate names the charged finding in gate-fix findings and adjudication checks_result", () => {
    const records = [
      script(1, {
        step: "cut-gates",
        slug: "a",
        tree: "tree-1",
        ok: false,
        checks: [reportCheck("unit", [["test-a", "a"]])],
      }),
      // Legacy record: no close-time attribution stamp.
      checksRecord(2, [
        reportCheck("unit", [
          ["test-a", "a renamed"],
          ["test-b", "test-b"],
        ]),
      ]),
    ];
    const vars = promptVars(
      promptVarsRuntime(),
      task("a"),
      "/worktree",
      records,
      1,
      DEFAULT_FLOWS["implement-review"]!,
      undefined,
      "implement",
    );
    // Gate-fix context: test-a is inherited from the cut, so test-b is the
    // charged difference and the gate is not wholly bypassed.
    expect(vars.findings).toContain("src/a.test.ts > test-b");
    expect(vars.findings).toMatch(/cut baseline/i);
    expect(vars.findings).toMatch(/charged/i);
    expect(vars.findings).not.toContain("inherited red bypassed");
    // Adjudication context: checks_result carries the same identification.
    expect(vars.checks_result).toContain("src/a.test.ts > test-b");
    expect(vars.checks_result).toMatch(/cut baseline/i);
    expect(vars.checks_result).toMatch(/charged/i);
    expect(vars.checks_result).not.toContain("inherited red bypassed");
  });
});
