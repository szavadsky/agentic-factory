import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CTRFReport } from "ctrf";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import { runGates } from "../../src/kernel/gates.js";
import {
  PACK_SECTIONS,
  renderContextPack,
} from "../../src/kernel/context-pack.js";
import {
  checkTestRuntimes,
  testRuntimeComparison,
} from "../../src/kernel/test-runtimes.js";
import type {
  Action,
  KernelRuntime,
  TaskFile,
} from "../../src/kernel/types.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  outcome,
  setupFlowRepo,
  writeTask,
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
    reportId: "00000000-0000-4000-8000-000000000022",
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

/** One task action with the state derived from the records it already wrote. */
async function taskStep(
  runtime: KernelRuntime,
  file: TaskFile,
  action: Action,
): Promise<void> {
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  await executeTaskAction(runtime, file, action, 1, state.tasks[file.slug]!);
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
    recordsDir: "/goal/records",
    tasksDir: "/goal/tasks",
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

describe("merged fixture runtime retention", () => {
  it("writes the per-test map once and renders the pack from the merge reference", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [
        {
          id: "tests",
          command: "mkdir -p reports && cp ctrf-fixture.json reports/ctrf.json",
          format: { ctrf: "reports/ctrf.json" },
        },
      ],
    });
    const baseWork = fs.mkdtempSync(path.join(os.tmpdir(), "rt-base-"));
    try {
      repo.writeFile(
        "ctrf-fixture.json",
        JSON.stringify(
          makeCtrfReport([
            {
              name: "alpha",
              status: "passed",
              duration: 350,
              filePath: "test/a.test.ts",
            },
            {
              name: "beta",
              status: "passed",
              duration: 900,
              filePath: "test/b.test.ts",
            },
          ]),
        ),
      );
      repo.commit("ctrf fixture");

      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
        ctx.writeOutcome(outcome({ summary: "v1" }));
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "approved", verdict: "approve" }));
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, goal, { fake: harness });

      fs.writeFileSync(
        path.join(baseWork, "ctrf.json"),
        JSON.stringify(
          makeCtrfReport([
            {
              name: "alpha",
              status: "passed",
              duration: 200,
              filePath: "test/a.test.ts",
            },
            {
              name: "beta",
              status: "passed",
              duration: 1200,
              filePath: "test/b.test.ts",
            },
          ]),
        ),
      );
      const baseGate = {
        id: "tests",
        command: "mkdir -p reports && cp ctrf.json reports/ctrf.json",
        serial: [],
        format: { ctrf: "reports/ctrf.json" },
      };
      const [baseCheck] = await runGates(
        gateRuntime(baseWork, [baseGate]),
        baseWork,
      );
      if (!baseCheck) throw new Error("expected baseCheck");
      await runtime.store.appendRecord(
        { iteration: 0, step: "baseline", round: 1, actor: "script" },
        { ok: true, checks: [baseCheck] },
      );

      const file = task("task", { scope: ["task.txt"] });
      await writeTask(runtime, file);
      await taskStep(runtime, file, {
        kind: "step",
        slug: "task",
        step: "implement",
        round: 1,
      });
      await taskStep(runtime, file, {
        kind: "step",
        slug: "task",
        step: "review",
        round: 1,
      });

      // A concurrent landing moves the head, so merge-checks cannot reuse the
      // task's checks run and the merged task writes its own map.
      const checkout = goalCheckout(repo, goal);
      fs.writeFileSync(path.join(checkout, "other.txt"), "other\n", "utf8");
      repo.git(["add", "other.txt"], { cwd: checkout });
      repo.git(["commit", "-m", "concurrent landing"], { cwd: checkout });
      await taskStep(runtime, file, { kind: "merge", slug: "task" });

      const records = await runtime.store.listRecords();
      const mergeChecks = records.find(
        (r) => r.slug === "task" && r.step === "merge-checks",
      );
      const merge = records.find(
        (r) => r.slug === "task" && r.step === "merge" && r.ok === true,
      );
      if (!mergeChecks || !merge) {
        throw new Error("expected a green merge-checks and merge");
      }
      expect(merge.cause ?? "").not.toContain("skipped merge-checks");

      const mapped = records.filter(
        (r) =>
          r.slug === "task" &&
          (r.checks ?? []).some((check) => checkTestRuntimes(check)),
      );
      expect(mapped.map((r) => r.step)).toEqual(["merge-checks"]);
      expect(merge.testRuntimesFrom).toBe(mergeChecks.seq);
      expect(
        (merge.checks ?? []).some((check) => checkTestRuntimes(check)),
      ).toBe(false);

      const comparison = testRuntimeComparison(records);
      expect(comparison?.goalStart.step).toBe("baseline");
      expect(comparison?.current?.seq).toBe(merge.seq);
      expect(comparison?.current?.tests).toEqual({
        "test/a.test.ts > alpha": 350,
        "test/b.test.ts > beta": 900,
      });
      expect(comparison?.deltaMs).toBe(-150);
      const pack = renderContextPack(basePackInput(comparison));
      expect(pack).toContain("## Test runtimes (current vs goal start)");
      expect(pack).toContain(
        "- total: 1.25s across 2 tests vs goal-start 1.40s across 2 tests (-150ms, -10.7%)",
      );
      expect(pack).toContain(
        "| test/b.test.ts > beta | 900ms | 1.20s | -300ms |",
      );
      expect(pack).toContain(
        "| test/a.test.ts > alpha | 350ms | 200ms | +150ms |",
      );

      // A record that kept no map still renders: the goal-start baseline is
      // the only comparison source.
      const beforeMerge = records.filter(
        (r) =>
          r.slug !== "task" ||
          (r.step !== "merge-checks" && r.step !== "merge"),
      );
      const fallback = testRuntimeComparison(beforeMerge);
      expect(fallback?.current).toBeNull();
      const fallbackPack = renderContextPack(basePackInput(fallback));
      expect(fallbackPack).toContain(
        "- goal-start: 1.40s across 2 tests (baseline)",
      );
      expect(fallbackPack).toContain("- current: not recorded");
    } finally {
      cleanupFlowRepo(repo);
      fs.rmSync(baseWork, { recursive: true, force: true });
    }
  }, 60_000);
});
