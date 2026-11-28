import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { commitAll } from "../../src/core/git/commit.js";
import { checkBase } from "../../src/kernel/baseline.js";
import { judgeGoalHead } from "../../src/kernel/integrate.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import { type GoalMetrics, writeMetrics } from "../../src/kernel/metrics.js";
import type {
  Action,
  KernelRuntime,
  TaskFile,
  TaskState,
} from "../../src/kernel/types.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  outcome,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";

interface Probe {
  dir: string;
  count: string;
}

function makeProbe(prefix: string): Probe {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, count: path.join(dir, "count") };
}

function runs(probe: Probe): number {
  try {
    const text = fs.readFileSync(probe.count, "utf8").trim();
    return text === "" ? 0 : text.split("\n").length;
  } catch {
    return 0;
  }
}

function cleanupProbe(probe: Probe): void {
  fs.rmSync(probe.dir, { recursive: true, force: true });
}

const quote = (value: string): string => `'${value}'`;

function greenCommand(probe: Probe): string {
  return `echo run >> ${quote(probe.count)}`;
}

/** Drives one real action and returns the freshly derived state. */
async function drive(
  runtime: KernelRuntime,
  file: TaskFile,
  action: Action,
): Promise<TaskState> {
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  await executeTaskAction(runtime, file, action, 1, state.tasks[file.slug]!);
  const after = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  return after.tasks[file.slug]!;
}

/** The task's checks records, in record order. */
async function checksRecords(runtime: KernelRuntime) {
  const records = await runtime.store.listRecords();
  return records.filter(
    (record) => record.slug === "a" && record.step === "checks",
  );
}

describe("tree-keyed task gate reuse", () => {
  it("runs no gate twice on an unchanged tree and re-runs them after a commit", async () => {
    const probe = makeProbe("factory-tree-reuse-");
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "green", command: greenCommand(probe) }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const file = task("a", { scope: ["a.txt"] });
      await writeTask(runtime, file);

      await drive(runtime, file, { kind: "checks", slug: "a" });
      expect(runs(probe)).toBe(1);
      const [first] = await checksRecords(runtime);
      expect(first!.reusedFrom).toBeUndefined();
      expect(first!.testRuns).toBe(1);

      await drive(runtime, file, { kind: "checks", slug: "a" });
      expect(runs(probe)).toBe(1);
      const sameTree = await checksRecords(runtime);
      expect(sameTree).toHaveLength(2);
      expect(sameTree[1]!.reusedFrom).toBe(sameTree[0]!.seq);
      expect(sameTree[1]!.tree).toBe(sameTree[0]!.tree);
      expect(sameTree[1]!.testRuns).toBe(0);
      expect(sameTree[1]!.wallMs).toBe(0);
      expect(sameTree[1]!.checks).toEqual(sameTree[0]!.checks);

      const ensured = await ensureTaskWorktree(runtime, file);
      expect(ensured.error).toBeUndefined();
      fs.writeFileSync(path.join(ensured.path!, "a.txt"), "a\n", "utf8");
      await commitAll(runtime.repo, ensured.path!, "factory: tree change");

      await drive(runtime, file, { kind: "checks", slug: "a" });
      expect(runs(probe)).toBe(2);
      const changed = await checksRecords(runtime);
      expect(changed).toHaveLength(3);
      expect(changed[2]!.reusedFrom).toBeUndefined();
      expect(changed[2]!.tree).not.toBe(changed[0]!.tree);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  }, 60_000);

  it("reuses an unchanged tree judged green under a pre-existing red", async () => {
    const probe = makeProbe("factory-tree-inherited-");
    const { repo, goal } = setupFlowRepo({
      gates: [
        { id: "red", command: `echo run >> ${quote(probe.count)}; false` },
      ],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const base = repo
        .git(["rev-parse", "HEAD"], { cwd: repo.dir })
        .stdout.trim();
      const baseline = await checkBase(
        runtime.configs,
        runtime.store,
        repo.dir,
        "main",
        base,
      );
      expect(baseline.ok).toBe(false);
      expect(runs(probe)).toBe(1);

      const file = task("a", { scope: ["a.txt"] });
      await writeTask(runtime, file);
      // The task's range starts at the base commit, so its clean log is green.
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "a",
          step: "implement",
          round: 1,
          actor: "agent",
          base,
        },
        { ok: true, checks: [] },
      );

      await drive(runtime, file, { kind: "checks", slug: "a" });
      const [first] = await checksRecords(runtime);
      expect(first!.ok).toBe(true);
      expect(first!.checks).toHaveLength(1);
      expect(first!.checks![0]!.name).toBe("red");
      expect(first!.checks![0]!.ok).toBe(false);
      expect(first!.checks![0]!.attribution).toBe("inherited");
      expect(runs(probe)).toBe(2);

      await drive(runtime, file, { kind: "checks", slug: "a" });
      const checks = await checksRecords(runtime);
      expect(checks).toHaveLength(2);
      expect(checks[1]!.reusedFrom).toBe(first!.seq);
      expect(checks[1]!.testRuns).toBe(0);
      expect(runs(probe)).toBe(2);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  }, 60_000);
});

/**
 * A reply-only fix leaves the tree the preceding checks judged. The turn still
 * owes a checks record, so the kernel reuses the verdict and the metrics count
 * one gate run against four turns.
 */
describe("gate reuse in the iteration metrics", () => {
  it("shows fewer gate runs than turns when a reply-only fix leaves the tree unchanged", async () => {
    const probe = makeProbe("factory-tree-metrics-");
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "green", command: greenCommand(probe) }],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
          ctx.writeOutcome(outcome({ summary: "v1" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({ summary: "task.txt: needs v2", verdict: "changes" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "review" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "replied without a change",
              replies: [{ finding: 1, reply: "already covered in v1" }],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({ summary: "approved", verdict: "approve" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "review" }) },
      );

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("task", { scope: ["task.txt"] }));
      const result = await runDispatch(runtime, { iteration: 1 });
      expect(result.reason).toBe("boundary");

      const records = await runtime.store.listRecords();
      const checks = records.filter(
        (record) => record.slug === "task" && record.step === "checks",
      );
      expect(checks).toHaveLength(2);
      expect(checks[1]!.reusedFrom).toBe(checks[0]!.seq);
      // Two checks records, one gate set: the second tree was already judged.
      expect(runs(probe)).toBe(1);

      await writeMetrics(runtime.store, {
        iteration: 1,
        status: "in-progress",
        records,
      });
      const metrics = yaml.parse(
        (await runtime.store.readFile("metrics.yaml"))!,
      ) as GoalMetrics;
      const one = metrics.iterations[0]!;
      const turns = records.filter(
        (record) =>
          record.iteration === 1 &&
          record.endedAt !== undefined &&
          record.actor === "agent",
      ).length;
      expect(one.turns).toBe(turns);
      expect(one.gateRuns).toBe(1);
      expect(one.gateRuns).toBeLessThan(turns);
      expect(one.testRuns).toBe(1);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  }, 60_000);
});

describe("cross-step reuse under a pre-existing red", () => {
  it("reuses a task tree green under a pre-existing red for the goal head", async () => {
    const probe = makeProbe("factory-inherited-head-");
    const { repo, goal } = setupFlowRepo({
      gates: [
        { id: "red", command: `echo run >> ${quote(probe.count)}; false` },
      ],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const base = repo
        .git(["rev-parse", "HEAD"], { cwd: repo.dir })
        .stdout.trim();
      const baseline = await checkBase(
        runtime.configs,
        runtime.store,
        repo.dir,
        "main",
        base,
      );
      expect(baseline.ok).toBe(false);
      expect(runs(probe)).toBe(1);

      const file = task("a", { scope: ["a.txt"] });
      await writeTask(runtime, file);
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "a",
          step: "implement",
          round: 1,
          actor: "agent",
          base,
        },
        { ok: true, checks: [] },
      );

      await drive(runtime, file, { kind: "checks", slug: "a" });
      const [first] = await checksRecords(runtime);
      expect(first!.ok).toBe(true);
      expect(runs(probe)).toBe(2);

      // The goal head matches the task's tree: judged green against the
      // recorded pre-existing red without re-running the gate.
      const judgement = await judgeGoalHead(
        runtime,
        1,
        await runtime.store.listRecords(),
      );
      expect(judgement?.record.seq).toBe(first!.seq);
      expect(judgement?.red).toEqual([]);
      expect(runs(probe)).toBe(2);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  }, 60_000);
});
