import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { commitAll } from "../../src/core/git/commit.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { checkBase } from "../../src/kernel/baseline.js";
import { judgeGoalHead } from "../../src/kernel/integrate.js";
import { type GoalMetrics, writeMetrics } from "../../src/kernel/metrics.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { driveAction } from "./drive-action.js";
import { task } from "./helpers.js";
import {
  cleanupProbe,
  makeProbe,
  type Probe,
  runs,
} from "./multirepo-landing-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function greenCommand(probe: Probe): string {
  return `echo run >> ${shellQuote(probe.count)}`;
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

      await driveAction(runtime, file, { kind: "checks", slug: "a" });
      expect(runs(probe)).toBe(1);
      const [first] = await checksRecords(runtime);
      expect(first!.reusedFrom).toBeUndefined();
      expect(first!.testRuns).toBe(1);

      await driveAction(runtime, file, { kind: "checks", slug: "a" });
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

      await driveAction(runtime, file, { kind: "checks", slug: "a" });
      expect(runs(probe)).toBe(2);
      const changed = await checksRecords(runtime);
      expect(changed).toHaveLength(3);
      expect(changed[2]!.reusedFrom).toBeUndefined();
      expect(changed[2]!.tree).not.toBe(changed[0]!.tree);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  });

  it("reuses an unchanged tree judged green under a pre-existing red", async () => {
    const probe = makeProbe("factory-tree-inherited-");
    const { repo, goal } = setupFlowRepo({
      gates: [
        { id: "red", command: `echo run >> ${shellQuote(probe.count)}; false` },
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

      await driveAction(runtime, file, { kind: "checks", slug: "a" });
      const [first] = await checksRecords(runtime);
      expect(first!.ok).toBe(true);
      expect(first!.checks).toHaveLength(1);
      expect(first!.checks![0]!.name).toBe("red");
      expect(first!.checks![0]!.ok).toBe(false);
      expect(first!.checks![0]!.attribution).toBe("inherited");
      expect(runs(probe)).toBe(2);

      await driveAction(runtime, file, { kind: "checks", slug: "a" });
      const checks = await checksRecords(runtime);
      expect(checks).toHaveLength(2);
      expect(checks[1]!.reusedFrom).toBe(first!.seq);
      expect(checks[1]!.testRuns).toBe(0);
      expect(runs(probe)).toBe(2);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  });
});

/**
 * A reply-only fix leaves the tree the preceding checks judged. The turn still
 * owes a checks record, so the kernel reuses the verdict and the metrics count
 * one gate run against four turns.
 */
describe("gate reuse in the iteration metrics", () => {
  it("shows fewer gate runs than turns when a reply-only fix leaves the tree unchanged", async () => {
    const probe = makeProbe("factory-tree-metrics-");
    try {
      await runDispatchScenario({
        repo: { gates: [{ id: "green", command: greenCommand(probe) }] },
        tasks: [task("task", { scope: ["task.txt"] })],
        script: (harness) => {
          harness.script(
            (req, ctx) => {
              fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "v1",
                  changeSummary: "add v1",
                }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step: "implement" }) },
          );
          harness.script(
            (req, ctx) => {
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "task.txt: needs v2",
                  verdict: "changes",
                  changeSummary: "request v2 change",
                }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step: "review" }) },
          );
          harness.script(
            (req, ctx) => {
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "replied without a change",
                  changeSummary: "reply to review finding",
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
                outcome({
                  ending: { ending: "integrate" },
                  summary: "approved",
                  verdict: "approve",
                  changeSummary: "approve task.txt",
                }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step: "review" }) },
          );
        },
        assert: async ({ dispatch, records, runtime }) => {
          expect(dispatch.reason).toBe("boundary");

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
        },
      });
    } finally {
      cleanupProbe(probe);
    }
  });
});

describe("cross-step reuse under a pre-existing red", () => {
  it("reuses a task tree green under a pre-existing red for the goal head", async () => {
    const probe = makeProbe("factory-inherited-head-");
    const { repo, goal } = setupFlowRepo({
      gates: [
        { id: "red", command: `echo run >> ${shellQuote(probe.count)}; false` },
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

      await driveAction(runtime, file, { kind: "checks", slug: "a" });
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
  });
});
