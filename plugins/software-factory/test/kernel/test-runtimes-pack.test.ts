import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import type { CTRFReport } from "ctrf";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import {
  contextPackRelPath,
  PACK_SECTIONS,
  renderContextData,
  renderContextPack,
} from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { runGates } from "../../src/kernel/gates.js";
import { PACK_PREP_STEP } from "../../src/kernel/pack-prep.js";
import { finishChecks, startChecks } from "../../src/kernel/record.js";
import { testRuntimeComparison } from "../../src/kernel/test-runtimes.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { script, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  outcome,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";

function makeCtrfReport(
  tests: Array<{
    name: string;
    status: "passed" | "failed" | "skipped" | "pending" | "other";
    duration: number;
    filePath?: string;
  }>,
): CTRFReport {
  return {
    reportFormat: "CTRF",
    specVersion: "0.3.0",
    reportId: "00000000-0000-4000-8000-000000000021",
    results: {
      tool: { name: "bun" },
      summary: {
        tests: tests.length,
        passed: tests.filter((t) => t.status === "passed").length,
        failed: tests.filter((t) => t.status === "failed").length,
        skipped: tests.filter((t) => t.status === "skipped").length,
        pending: tests.filter((t) => t.status === "pending").length,
        other: tests.filter((t) => t.status === "other").length,
        start: 0,
        stop: 100,
      },
      tests,
    },
  };
}

function gateRuntime(
  root: string,
  gates: KernelRuntime["configs"]["repo"]["gates"],
): KernelRuntime {
  return {
    paths: { repoRoot: root },
    store: { goalDir: root },
    configs: { repo: { gates } },
  } as unknown as KernelRuntime;
}

function basePackInput(
  testRuntimes?: ReturnType<typeof testRuntimeComparison>,
) {
  const tasks = [task("alpha")];
  return {
    goal: "demo",
    iteration: 2,
    intentPath: "/goal/intent.md",
    planPath: "/goal/plan.md",
    checkout: "/wt/demo",
    integrationBranch: "factory/demo",
    headHash: "abcdef1234567890",
    tasksDir: "/goal/tasks",
    dataPath: "/goal/iterations/2/context-data.json",
    tasks,
    state: derive(tasks, []),
    steers: [],
    setup: [],
    gates: [],
    ...(testRuntimes ? { testRuntimes } : {}),
    forwarded: [],
    debts: [],
    fullSections: PACK_SECTIONS,
  };
}

describe("test runtimes pack rendering", () => {
  it("handles zero goal-start total without NaN and renders single-run state", () => {
    const single = [
      script(1, {
        iteration: 0,
        step: "baseline",
        checks: [
          {
            name: "tests",
            ok: true,
            summary: "pass",
            output: "",
            fingerprint: "fp",
            details: { testRuntimes: { "fast.test.ts > zero": 0 } },
          },
        ],
      }),
    ];
    const singlePack = renderContextPack(
      basePackInput(testRuntimeComparison(single)),
    );
    expect(singlePack).toContain("## Test runtimes (current vs goal start)");
    expect(singlePack).toContain("- goal-start: 0ms across 1 test (baseline)");
    expect(singlePack).toContain("- current: not recorded");

    const two = [
      ...single,
      script(2, {
        iteration: 1,
        slug: "t1",
        step: "checks",
        checks: [
          {
            name: "tests",
            ok: true,
            summary: "pass",
            output: "",
            fingerprint: "fp",
            details: { testRuntimes: { "fast.test.ts > zero": 25 } },
          },
        ],
      }),
    ];
    const cmp = testRuntimeComparison(two);
    expect(cmp?.deltaMs).toBe(25);
    expect(cmp?.deltaPct).toBeNull();
    const pack = renderContextPack(basePackInput(cmp));
    expect(pack).toContain(
      "- total: 25ms across 1 shared test vs goal-start 0ms (+25ms); 0 only at goal start, 0 only now",
    );
  });

  it("caps the markdown table at 20 rows while keeping every test in context-data.json", () => {
    const many = (offset: number) =>
      Object.fromEntries(
        Array.from({ length: 25 }, (_, i) => [
          `test/f${i}.test.ts > case ${i}`,
          10 + i + offset,
        ]),
      );
    const records = [
      script(1, {
        iteration: 0,
        step: "baseline",
        checks: [
          {
            name: "tests",
            ok: true,
            summary: "pass",
            output: "",
            fingerprint: "fp",
            details: { testRuntimes: many(0) },
          },
        ],
      }),
      script(2, {
        iteration: 1,
        slug: "t1",
        step: "goal-head",
        checks: [
          {
            name: "tests",
            ok: true,
            summary: "pass",
            output: "",
            fingerprint: "fp",
            details: { testRuntimes: many(5) },
          },
        ],
      }),
    ];
    const input = basePackInput(testRuntimeComparison(records));
    const pack = renderContextPack(input);
    expect(pack).toContain(
      "- ... +5 more tests (full list in context-data.json)",
    );
    const data = JSON.parse(renderContextData(input));
    expect(Object.keys(data.testRuntimes.goalStart.tests)).toHaveLength(25);
    expect(Object.keys(data.testRuntimes.current.tests)).toHaveLength(25);
  });

  it("renders a removed row for a test present at goal start and absent now", () => {
    const records = [
      script(1, {
        iteration: 0,
        step: "baseline",
        checks: [
          {
            name: "tests",
            ok: true,
            summary: "pass",
            output: "",
            fingerprint: "fp",
            details: {
              testRuntimes: {
                "test/kept.test.ts > kept": 100,
                "test/removed.test.ts > gone": 400,
              },
            },
          },
        ],
      }),
      script(2, {
        iteration: 1,
        slug: "t1",
        step: "checks",
        checks: [
          {
            name: "tests",
            ok: true,
            summary: "pass",
            output: "",
            fingerprint: "fp",
            details: {
              testRuntimes: { "test/kept.test.ts > kept": 120 },
            },
          },
        ],
      }),
    ];
    const pack = renderContextPack(
      basePackInput(testRuntimeComparison(records)),
    );
    expect(pack).toContain(
      "| test/removed.test.ts > gone | - | 400ms | removed |",
    );
  });

  it("says no comparison when the pair ran under different conditions", () => {
    const conditions = {
      cache: "miss" as const,
      workers: 10,
      fileCount: 259,
      suite: "fast",
    };
    const records = [
      script(1, {
        iteration: 0,
        step: "baseline",
        checks: [
          {
            name: "tests",
            ok: true,
            summary: "pass",
            output: "",
            fingerprint: "fp",
            details: {
              testRuntimes: { "test/a.test.ts > alpha": 200 },
              testRunConditions: conditions,
            },
          },
        ],
      }),
      script(2, {
        iteration: 1,
        slug: "t1",
        step: "checks",
        checks: [
          {
            name: "tests",
            ok: true,
            summary: "pass",
            output: "",
            fingerprint: "fp",
            details: {
              testRuntimes: { "test/a.test.ts > alpha": 100 },
              testRunConditions: { ...conditions, workers: 4 },
            },
          },
        ],
      }),
    ];
    const input = basePackInput(testRuntimeComparison(records));
    const pack = renderContextPack(input);
    expect(pack).toContain(
      "- no comparison: the runs' conditions differ (goal-start suite fast, 10 workers, 259 files, cache miss; current suite fast, 4 workers, 259 files, cache miss)",
    );
    expect(pack).not.toContain("| test | current | goal-start | delta |");
    const collapsed = renderContextPack({ ...input, fullSections: [] });
    expect(collapsed).toContain(
      "- no comparison: goal-start and current ran under different conditions",
    );
  });
});

describe("boundary pack CTRF comparison", () => {
  it("renders current versus goal start from two recorded CTRF runs in context-pack.md", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "# Milestone 1\n\n## later\nPending.\n",
        "utf8",
      );

      const workA = makeTmp("ctrf-run-a-");
      const workB = makeTmp("ctrf-run-b-");
      try {
        const ctrfGate = {
          id: "tests",
          command: "mkdir -p reports && cp ctrf.json reports/ctrf.json",
          format: { ctrf: "reports/ctrf.json" },
        };
        fs.writeFileSync(
          path.join(workA, "ctrf.json"),
          JSON.stringify(
            makeCtrfReport([
              {
                name: "alpha",
                status: "passed",
                duration: 200,
                filePath: `${workA}/test/a.test.ts`,
              },
              {
                name: "beta",
                status: "passed",
                duration: 1200,
                filePath: `${workA}/test/b.test.ts`,
              },
              {
                name: "gamma",
                status: "passed",
                duration: 100,
                filePath: `${workA}/test/c.test.ts`,
              },
            ]),
          ),
        );
        const [baseCheck] = await runGates(
          gateRuntime(workA, [ctrfGate]),
          workA,
        );
        if (!baseCheck) throw new Error("expected baseCheck");
        await runtime.store.appendRecord(
          { iteration: 0, step: "baseline", round: 1, actor: "script" },
          { ok: true, checks: [baseCheck] },
        );

        fs.writeFileSync(
          path.join(workB, "ctrf.json"),
          JSON.stringify(
            makeCtrfReport([
              {
                name: "alpha",
                status: "passed",
                duration: 350,
                filePath: `${workB}/test/a.test.ts`,
              },
              {
                name: "beta",
                status: "passed",
                duration: 900,
                filePath: `${workB}/test/b.test.ts`,
              },
              {
                name: "gamma",
                status: "passed",
                duration: 50,
                filePath: `${workB}/test/c.test.ts`,
              },
            ]),
          ),
        );
        const [curCheck] = await runGates(
          gateRuntime(workB, [ctrfGate]),
          workB,
        );
        if (!curCheck) throw new Error("expected curCheck");
        const turn = await startChecks(
          runtime.store,
          { iteration: 1, slug: "alpha", round: 1 },
          { step: "merge-checks" },
        );
        await finishChecks(turn, [curCheck]);
      } finally {
        fs.rmSync(workA, { recursive: true, force: true });
        fs.rmSync(workB, { recursive: true, force: true });
      }

      harness.script(
        (req, ctx) => {
          fs.appendFileSync(
            path.join(runtime.store.goalDir, "plan.md"),
            "\n## next\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({ summary: "reviewed runtimes", decision: "continue" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "no tasks" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "pasted the runtimes",
              packFullSections: ["testRuntimes"],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: PACK_PREP_STEP }) },
      );

      await runBoundary(runtime, { relaunch: false, iteration: 2 });
      const pack = fs.readFileSync(
        path.join(runtime.store.goalDir, contextPackRelPath(2)),
        "utf8",
      );
      expect(pack).toContain("## Test runtimes (current vs goal start)");
      expect(pack).toContain(
        "- total: 1.30s across 3 shared tests vs goal-start 1.50s (-200ms, -13.3%); 0 only at goal start, 0 only now",
      );
      expect(pack).toContain(
        "| test/b.test.ts > beta | 900ms | 1.20s | -300ms |",
      );
      expect(pack).toContain(
        "| test/a.test.ts > alpha | 350ms | 200ms | +150ms |",
      );
      expect(pack).toContain(
        "| test/c.test.ts > gamma | 50ms | 100ms | -50ms |",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
