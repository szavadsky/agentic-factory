import { describe, expect, it } from "bun:test";
import type { CheckResult } from "../../src/core/checks/types.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { derive } from "../../src/kernel/derive.js";
import { gateAdjudicationCoverage } from "../../src/kernel/gate-adjudication.js";
import { settleGateAdjudications } from "../../src/kernel/gate-adjudication-settle.js";
import {
  preexistingRed,
  recordedBaseGates,
} from "../../src/kernel/baseline.js";
import { cutPreexisting } from "../../src/kernel/cut-gates.js";
import { newGateFailures } from "../../src/kernel/gates.js";
import {
  readGateLedger,
  recordGoalGateRun,
} from "../../src/kernel/gate-identity-ledger.js";
import { STOPPED_TASK_SETTLER_STEP } from "../../src/kernel/pending-signal.js";
import { buildStatus } from "../../src/kernel/status.js";
import { statusSchema } from "../../src/kernel/status-schema.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type {
  FlowDefinition,
  GateAdjudication,
  KernelRuntime,
  StepRecord,
  TaskFile,
} from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { implement } from "./derive-builders.js";
import { rec, script, task } from "./helpers.js";
import { redFindingsCheck } from "./repair-fixtures.js";

const TEST_FILE = "suite/a.test.ts";

const FLOWS: Record<string, FlowDefinition> = {
  "implement-review": {
    steps: [
      { id: "implement", prompt: "implementer", alias: "implementer" },
      {
        id: "review",
        prompt: "reviewer",
        alias: "reviewer",
        review: true,
        deliverable: "verdict",
      },
    ],
  },
};

function decideWith(
  seq: number,
  verdict: "approve" | "changes" | "reject",
  gateAdjudications: GateAdjudication[],
  slug = "a",
): StepRecord {
  return rec(seq, {
    slug,
    step: STOPPED_TASK_SETTLER_STEP,
    outcome: {
      ending: { ending: "integrate" },
      summary: `decided ${verdict}`,
      concerns: [],
      forward: [],
      verdict,
      gateAdjudications,
    },
  });
}

const flakyUnit: GateAdjudication = {
  gate: "unit",
  test: TEST_FILE,
  disposition: "flaky",
  evidence: "passed on retry under no load",
};

function fakeRuntime(records: StepRecord[], initial: TaskFile[] = [task("a")]) {
  const written: TaskFile[] = [];
  const all = [...initial];
  const files = new Map<string, string>();
  const runtime = {
    store: {
      goalDir: "/failures-judged-singly-goal",
      recordsDir: "/failures-judged-singly-records",
      listTasks: async () => [...all],
      listRecords: async () => [...records],
      readFile: async (rel: string) => files.get(rel) ?? null,
      writeFile: async (path: string, content: string) => {
        files.set(path, content);
      },
      tasks: {
        write: async (file: TaskFile) => {
          const existing = all.findIndex((t) => t.slug === file.slug);
          if (existing >= 0) all[existing] = file;
          else all.push(file);
          written.push(file);
        },
      },
    },
    configs: {
      repo: { gates: [] },
      process: {
        flows: FLOWS,
        taskTypes: {
          [CICD_REPAIR_TYPE]: { flow: "implement-review", kind: "development" },
        },
      },
    },
  } as unknown as KernelRuntime;
  return { runtime, written };
}

function redLogCheck(name: string, output: string, repo?: string): CheckResult {
  return {
    name,
    ok: false,
    summary: "exit 1",
    output,
    fingerprint: `${name}:${output}`,
    details: { findingSource: "log" },
    ...(repo ? { repo } : {}),
  };
}

describe("cut red identity per test", () => {
  it("charges a test that was green at the cut even when its script was red", () => {
    const cut = script(1, {
      step: "cut-gates",
      slug: "alpha",
      tree: "tree-1",
      ok: false,
      checks: [redLogCheck("unit", "FAIL suite/a.test.ts")],
    });
    const inherited = cutPreexisting([cut], "alpha");
    expect(
      newGateFailures(
        [redLogCheck("unit", "FAIL suite/a.test.ts\nFAIL suite/b.test.ts")],
        inherited,
      ).map((c) => c.name),
    ).toEqual(["unit"]);
    expect(
      newGateFailures([redLogCheck("unit", "FAIL suite/a.test.ts")], inherited),
    ).toEqual([]);
  });
});

describe("preexisting identity per repo", () => {
  it("matches baseline reds only in the same repo", () => {
    const base = recordedBaseGates([
      script(1, {
        step: "baseline",
        actor: "script",
        base: "a1",
        repo: "r1",
        ok: false,
        checks: [redLogCheck("unit", "boom")],
      }),
      script(2, {
        step: "baseline",
        actor: "script",
        base: "b1",
        repo: "r2",
        ok: true,
        checks: [
          {
            name: "unit",
            ok: true,
            summary: "pass",
            output: "",
            fingerprint: "fp-unit",
          },
        ],
      }),
    ])!;
    const pre = preexistingRed(base);
    const inR1 = {
      ...redLogCheck("unit", "boom"),
      repo: "r1",
    };
    const inR2 = {
      ...redLogCheck("unit", "boom"),
      repo: "r2",
    };
    expect(newGateFailures([inR1], pre)).toEqual([]);
    expect(newGateFailures([inR2], pre).map((c) => c.name)).toEqual(["unit"]);
  });
});

describe("per-failure gate adjudication", () => {
  const logTwoFailing: CheckResult = {
    name: "unit",
    ok: false,
    summary: "2 failing",
    output: "suite/a.test.ts failed\nsuite/b.test.ts failed",
    fingerprint: "fp-unit",
    details: { findingSource: "log" },
  };

  it("clears only the judged failure of two in one script", () => {
    const coverage = gateAdjudicationCoverage([logTwoFailing], [flakyUnit]);
    expect(coverage.covered).toBe(false);
    expect(coverage.confirmed).toEqual([flakyUnit]);

    const state = derive(
      [task("a")],
      [
        implement(1),
        script(2, { step: "checks", ok: false, checks: [logTwoFailing] }),
        decideWith(3, "approve", [flakyUnit]),
      ],
    );
    expect(state.tasks.a!.phase).toBe("implement");
    expect(state.tasks.a!.gateFix).toBe(true);
  });

  it("lets a wrong-rule judgement merge and opens one narrowing repair", async () => {
    const wrongRule: GateAdjudication = {
      gate: "unit",
      test: TEST_FILE,
      disposition: "wrong-rule",
      evidence: "the rule misfires on a right test",
    };
    const records = [
      implement(1),
      redFindingsCheck(2),
      decideWith(3, "approve", [wrongRule]),
    ];
    const state = derive([task("a")], records, FLOWS);
    expect(state.tasks.a!.phase).toBe("review");
    expect(state.tasks.a!.gateFix).toBeUndefined();

    const { runtime, written } = fakeRuntime(records);
    await settleGateAdjudications(runtime, state);
    await settleGateAdjudications(runtime, state);
    expect(written).toHaveLength(1);
    expect(written[0]!.type).toBe(CICD_REPAIR_TYPE);
    expect(written[0]!.body).toContain("narrow the rule");
    expect(written[0]!.body).toContain("the rule misfires on a right test");
    expect(written[0]!.body).toContain("confirmed by stopped-task-settler");
  });

  for (const [label, output] of [
    [
      "forbidden import",
      "forbidden import: plugins/software-factory/src/a.ts imports ../b",
    ],
    [
      "license",
      'dependency license lint: left-pad: license "GPL-3.0" is outside the allowlist',
    ],
    [
      "source-available license",
      'dependency license lint: gpl-helper@1.0.0: license "BUSL-1.1" is outside the allowlist',
    ],
    [
      "derive purity import",
      "derive purity lint: store reached via src/kernel/derive-task-facts.ts -> src/kernel/store.ts",
    ],
  ] as const) {
    it(`does not clear a forbidden failure claimed as a wrong rule: ${label}`, async () => {
      const red: CheckResult = {
        name: "lint",
        ok: false,
        summary: "1 failing",
        output,
        fingerprint: "fp-lint",
        details: { findingSource: "log" },
      };
      const wrongRule: GateAdjudication = {
        gate: "lint",
        disposition: "wrong-rule",
        evidence: "claimed misfire",
      };
      const records = [
        implement(1),
        script(2, { step: "checks", ok: false, checks: [red] }),
        decideWith(3, "approve", [wrongRule]),
      ];
      const state = derive([task("a")], records, FLOWS);
      expect(state.tasks.a!.phase).toBe("implement");
      expect(state.tasks.a!.gateFix).toBe(true);

      const { runtime, written } = fakeRuntime(records);
      await settleGateAdjudications(runtime, state);
      expect(written).toHaveLength(0);
    });
  }

  for (const expression of [
    "BSD-1-Clause",
    "MIT OR GPL-3.0-only",
    "(MIT OR GPL-3.0-or-later)",
  ]) {
    it("clears permissive and dual-licensed allowlist misses as a wrong rule", async () => {
      const red: CheckResult = {
        name: "lint",
        ok: false,
        summary: "1 failing",
        output: `dependency license lint: gpl-helper@1.0.0: license "${expression}" is outside the allowlist`,
        fingerprint: "fp-lint",
        details: { findingSource: "log" },
      };
      const wrongRule: GateAdjudication = {
        gate: "lint",
        disposition: "wrong-rule",
        evidence: `${expression} is allowed`,
      };
      const records = [
        implement(1),
        script(2, { step: "checks", ok: false, checks: [red] }),
        decideWith(3, "approve", [wrongRule]),
      ];
      const state = derive([task("a")], records, FLOWS);
      expect(state.tasks.a!.phase).toBe("review");
      expect(state.tasks.a!.gateFix).toBeUndefined();

      const { runtime, written } = fakeRuntime(records);
      await settleGateAdjudications(runtime, state);
      expect(written).toHaveLength(1);
      expect(written[0]!.body).toContain("narrow the rule");
      expect(written[0]!.body).toContain(expression);
    });
  }

  it("scopes forbidden detection to the matched finding in a mixed check", async () => {
    const red: CheckResult = {
      name: "lint",
      ok: false,
      summary: "2 failing",
      output: "",
      fingerprint: "fp-lint",
      details: {
        findingSource: "structured",
        findings: [
          {
            file: "src/kernel/a.ts",
            check: "lint",
            tool: "eslint",
            rule: "noRestrictedImports",
            severity: "error",
            fingerprint: "fp-a",
            message: "store import is restricted in pure modules",
          },
          {
            file: "src/kernel/b.ts",
            check: "lint",
            tool: "eslint",
            rule: "naming",
            severity: "error",
            fingerprint: "fp-b",
            message: "function name violates naming convention",
          },
        ],
      },
    };
    const wrongA: GateAdjudication = {
      gate: "lint",
      test: "src/kernel/a.ts",
      disposition: "wrong-rule",
      evidence: "a.ts rule misfires on a right import",
    };
    const wrongB: GateAdjudication = {
      gate: "lint",
      test: "src/kernel/b.ts",
      disposition: "wrong-rule",
      evidence: "b.ts naming rule misfires on a right name",
    };
    expect(gateAdjudicationCoverage([red], [wrongB])).toEqual({
      covered: false,
      broken: false,
      confirmed: [wrongB],
    });
    expect(gateAdjudicationCoverage([red], [wrongA, wrongB])).toEqual({
      covered: true,
      broken: true,
      confirmed: [wrongB],
    });

    const records = [
      implement(1),
      script(2, { step: "checks", ok: false, checks: [red] }),
      decideWith(3, "approve", [wrongA, wrongB]),
    ];
    const state = derive([task("a")], records, FLOWS);
    expect(state.tasks.a!.phase).toBe("implement");
    expect(state.tasks.a!.gateFix).toBe(true);

    const { runtime, written } = fakeRuntime(records);
    await settleGateAdjudications(runtime, state);
    expect(written).toHaveLength(1);
    expect(written[0]!.body).toContain(wrongB.evidence);
    expect(written[0]!.body).toContain("narrow the rule");
    expect(written[0]!.body).not.toContain(wrongA.evidence);
  });

  it("keeps the same failure in two repos as two repairs", async () => {
    const recordFor = (seq: number, slug: string, repo: string) => [
      { ...implement(seq), slug },
      { ...redFindingsCheck(seq + 1), slug, repo },
      { ...decideWith(seq + 2, "approve", [{ ...flakyUnit, repo }]), slug },
    ];
    const records = [...recordFor(1, "a", "r1"), ...recordFor(4, "b", "r2")];
    const { runtime, written } = fakeRuntime(records, [task("a"), task("b")]);
    await settleGateAdjudications(
      runtime,
      derive([task("a"), task("b")], records, FLOWS),
    );
    expect(written).toHaveLength(2);
  });
});

describe("status gate adjudications", () => {
  it("names the failure, the judge and the reason", () => {
    const adjudicated = rec(1, {
      slug: "a",
      step: "review",
      outcome: {
        ending: { ending: "integrate" },
        summary: "reviewed",
        concerns: [],
        forward: [],
        verdict: "approve",
        gateAdjudications: [
          {
            gate: "tests",
            test: "test/kernel/widget.test.ts",
            disposition: "wrong-rule",
            evidence: "the rule misfires on a right case",
          },
        ],
      },
    });
    const tasks = [task("a")];
    const status = buildStatus({
      goal: "demo",
      state: derive(tasks, [adjudicated]),
      tasks,
      records: [adjudicated],
    });
    expect(statusSchema.parse(status).gateAdjudications).toEqual([
      expect.objectContaining({
        slug: "a",
        gate: "tests",
        test: "test/kernel/widget.test.ts",
        disposition: "wrong-rule",
        evidence: "the rule misfires on a right case",
        judge: "review",
        seq: 1,
      }),
    ]);
  });
});

describe("gate ledger identity per repo", () => {
  it("keeps the same gate and test failure in two repos as two entries", async () => {
    const root = makeTmp("gate-ledger-repo");
    const goalDir = `${root}/goal`;
    const recordsDir = `${root}/records`;
    try {
      const store = createFolderStore(
        goalDir,
        undefined,
        {},
        undefined,
        recordsDir,
      );
      await store.ensureLayout();
      const red = redLogCheck("unit", "boom");
      await recordGoalGateRun(store, [red], {
        source: "baseline",
        ownerId: "base-r1",
        repo: "r1",
      });
      await recordGoalGateRun(store, [red], {
        source: "baseline",
        ownerId: "base-r2",
        repo: "r2",
      });
      const ledger = await readGateLedger(store);
      expect(ledger.entries).toHaveLength(2);
      expect(
        ledger.entries
          .map((entry) => ({
            repo: entry.repo,
            owner: entry.owner?.id,
          }))
          .sort((a, b) => (a.repo ?? "").localeCompare(b.repo ?? "")),
      ).toEqual([
        { repo: "r1", owner: "base-r1" },
        { repo: "r2", owner: "base-r2" },
      ]);
    } finally {
      removeTreeSync(root);
    }
  });
});
