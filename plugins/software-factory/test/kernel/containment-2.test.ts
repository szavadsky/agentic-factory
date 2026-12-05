import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { writeYamlAtomic } from "../../src/core/records/io.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { appendFinish } from "../../src/kernel/record.js";
import { spikeReportPath } from "../../src/kernel/spike-report.js";
import { sealRecord, unsealRecord } from "../../src/kernel/store.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  containmentSnapshot,
  containmentViolation,
  ensureTaskWorktree,
} from "../../src/kernel/worktree.js";
import { noBound } from "../helpers/consult-bound.js";
import { causeText, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function scriptSpanningMergeImplementTurns(
  harness: FakeHarness,
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  checkout: string,
  headWatch: { initial: string; observed: string },
): void {
  // Each turn is bound to its slug and step: alpha's implement waits on
  // beta's merge of the shared checkout, so a swapped handler would
  // write alpha.txt into the wrong worktree. The poll below is a latch
  // on that real merge, not turn ordering.
  harness.script(
    async (req, ctx) => {
      for (
        let i = 0;
        i < 500 && headWatch.observed === headWatch.initial;
        i += 1
      ) {
        const head = repo
          .git(["rev-parse", "HEAD"], { cwd: checkout })
          .stdout.trim();
        if (head !== headWatch.initial) headWatch.observed = head;
        else await new Promise((resolve) => setTimeout(resolve, 10));
      }
      fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n", "utf8");
      ctx.writeOutcome(
        outcome({ summary: "alpha implemented", changeSummary: "add alpha" }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "alpha", step: "implement" }) },
  );
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
      ctx.writeOutcome(
        outcome({ summary: "beta implemented", changeSummary: "add beta" }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "beta", step: "implement" }) },
  );
}

function scriptSpanningMergeReviewTurns(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "beta approved",
          verdict: "approve",
          changeSummary: "add beta",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "beta", step: "review" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "alpha approved",
          verdict: "approve",
          changeSummary: "add alpha",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "alpha", step: "review" }) },
  );
}

function registerAgentContainmentPart10(): void {
  it("merges a task whose turn spans another task's merge of the shared checkout", async () => {
    const { repo, goal } = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    try {
      const checkout = goalCheckout(repo, goal);
      const headWatch = { initial: "", observed: "" };
      const harness = new FakeHarness({ id: "fake" });
      scriptSpanningMergeImplementTurns(harness, repo, checkout, headWatch);
      scriptSpanningMergeReviewTurns(harness);

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      headWatch.initial = repo
        .git(["rev-parse", "HEAD"], { cwd: checkout })
        .stdout.trim();
      headWatch.observed = headWatch.initial;
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(result.reason).toBe("boundary");

      const records = await runtime.store.listRecords();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(headWatch.observed).not.toBe(headWatch.initial);
      expect(state.tasks.alpha!.status).toBe("merged");
      expect(state.tasks.beta!.status).toBe("merged");
      expect(records.filter((r) => r.step === "containment")).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerAgentContainmentPart11(): void {
  it("ignores the operator mailbox and a concurrent PM turn's writes", async () => {
    const { repo, goal, goalDir } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = task("task", { scope: ["task.txt"] });
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const snapshot = await containmentSnapshot(runtime, ensured.path);

      // A steer arrives while the turn runs and a PM turn structures it before
      // the turn settles. The plan, task file and hold are the PM's writes.
      fs.writeFileSync(
        path.join(goalDir, "mailbox/inbox/s1.md"),
        "steer\n",
        "utf8",
      );
      await runtime.store.appendRecord(
        { iteration: 1, step: "pm", round: 1, actor: "agent" },
        { ok: true },
      );
      fs.writeFileSync(
        path.join(goalDir, "plan.md"),
        "# Plan\n\n## other\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(runtime.store.tasksDir, "task.md"),
        "# the PM rewrote this\n",
        "utf8",
      );
      fs.mkdirSync(path.join(goalDir, "mailbox/holds"), { recursive: true });
      fs.writeFileSync(
        path.join(goalDir, "mailbox/holds/s1.yaml"),
        "slugs: []\n",
        "utf8",
      );

      expect(
        await containmentViolation(
          runtime,
          ensured.path,
          ensured.branch,
          snapshot,
        ),
      ).toBeUndefined();
      expect(fs.existsSync(path.join(goalDir, "mailbox/inbox/s1.md"))).toBe(
        true,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerAgentContainmentPart12(): void {
  it("ignores a sealed record the kernel reopens and rewrites", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = task("task", { scope: ["task.txt"] });
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      const sealed = await runtime.store.startRecord({
        iteration: 1,
        step: "checks",
        round: 1,
        actor: "script",
        slug: "task",
      });
      await sealed.finish({
        ok: true,
        outcome: outcome({ summary: "gates green" }),
      });
      const snapshot = await containmentSnapshot(runtime, ensured.path);

      // A kernel-owned rewrite reopens the sealed record and seals it again.
      const rewritten = outcome({ summary: "gates green after a rewrite" });
      await unsealRecord(sealed.dir);
      await writeYamlAtomic(sealed.outcomePath, rewritten);
      await sealRecord(sealed.dir);

      expect(fs.statSync(sealed.outcomePath).mode & 0o777).toBe(0o444);
      expect(
        await containmentViolation(
          runtime,
          ensured.path,
          ensured.branch,
          snapshot,
        ),
      ).toBeUndefined();
      expect((await runtime.store.listRecords())[0]!.outcome).toEqual(
        rewritten,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerAgentContainmentPart13(): void {
  it("ignores a record that closes after the turn started", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = task("task", { scope: ["task.txt"] });
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);

      const open = await runtime.store.startRecord({
        iteration: 1,
        step: "merge",
        round: 1,
        actor: "script",
        slug: "other",
      });
      const snapshot = await containmentSnapshot(runtime, ensured.path);
      await open.finish({ ok: true });

      expect(
        await containmentViolation(
          runtime,
          ensured.path,
          ensured.branch,
          snapshot,
        ),
      ).toBeUndefined();
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerAgentContainmentPart14(): void {
  it("ignores another spike's finish landing inside a turn's window", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const running = task("task", { scope: ["task.txt"] });
      await writeTask(runtime, running);
      const ensured = await ensureTaskWorktree(runtime, running);
      const probe = task("probe", {
        kind: "spike",
        flow: "spike",
        scope: ["spike area"],
      });
      await writeTask(runtime, probe);
      const probeTree = await ensureTaskWorktree(runtime, probe);
      const snapshot = await containmentSnapshot(runtime, ensured.path);

      // A sibling spike commits its report and finishes while this turn runs.
      const report = "# Finding\nOne copy.\n";
      const reportFile = path.join(probeTree.path, spikeReportPath("probe"));
      fs.mkdirSync(path.dirname(reportFile), { recursive: true });
      fs.writeFileSync(reportFile, report, "utf8");
      repo.git(["add", "-A"], { cwd: probeTree.path });
      repo.git(["commit", "-m", "spike report"], { cwd: probeTree.path });
      const commit = repo
        .git(["rev-parse", "HEAD"], { cwd: probeTree.path })
        .stdout.trim();
      await appendFinish(
        runtime.store,
        { iteration: 1, slug: "probe", round: 1 },
        probe,
        commit,
      );

      expect(
        await containmentViolation(
          runtime,
          ensured.path,
          ensured.branch,
          snapshot,
        ),
      ).toBeUndefined();
      const finish = (await runtime.store.listRecords()).find(
        (r) => r.slug === "probe" && r.step === "finish",
      )!;
      expect(finish.report).toBe(`${commit}:${spikeReportPath("probe")}`);
      expect(
        fs.existsSync(
          path.join(runtime.store.goalDir, "finish/probe/report.md"),
        ),
      ).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerAgentContainmentPart15(): void {
  it("ignores a sibling kernel write under the goal dir during a turn", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      let runtime!: KernelRuntime;
      harness.script(async (req, ctx) => {
        // 00728: a sibling kernel step wrote finish/<slug>/report.md while a
        // qa turn ran, and containment blamed the turn. The kernel's writer
        // declares the path; a declared write is never the turn's.
        await runtime.store.writeFile(
          "finish/probe/report.md",
          "# Finding\nOne copy.\n",
        );
        fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
        ctx.writeOutcome(
          outcome({ summary: "implemented", changeSummary: "add task.txt" }),
        );
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "approved",
            verdict: "approve",
            changeSummary: "add task.txt",
          }),
        );
        return fakeTurnResult(req);
      });

      runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("task", { scope: ["task.txt"] }));
      await runDispatch(runtime, { ...noBound, iteration: 1 });

      const records = await runtime.store.listRecords();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.task!.status).toBe("merged");
      expect(
        fs.existsSync(
          path.join(runtime.store.goalDir, "finish/probe/report.md"),
        ),
      ).toBe(true);
      expect(
        records.filter((r) => r.slug === "task" && r.step === "park"),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerAgentContainmentPart16(): void {
  it("merges a turn without parking when a write lands at a goal report path", async () => {
    const { repo, goal, goalDir } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        fs.mkdirSync(path.join(goalDir, "finish/probe"), { recursive: true });
        fs.writeFileSync(
          path.join(goalDir, "finish/probe/report.md"),
          "# Report\n",
          "utf8",
        );
        fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
        ctx.writeOutcome(
          outcome({ summary: "implemented", changeSummary: "add task.txt" }),
        );
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "approved",
            verdict: "approve",
            changeSummary: "add task.txt",
          }),
        );
        return fakeTurnResult(req);
      });

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("task", { scope: ["task.txt"] }));
      await runDispatch(runtime, { ...noBound, iteration: 1 });

      const records = await runtime.store.listRecords();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.task!.status).toBe("merged");
      expect(
        records.filter((r) => r.slug === "task" && r.step === "park"),
      ).toHaveLength(0);
      expect(records.filter((r) => r.step === "containment")).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

describe("agent containment", () => {
  registerAgentContainmentPart10();

  registerAgentContainmentPart11();

  registerAgentContainmentPart12();

  registerAgentContainmentPart13();

  registerAgentContainmentPart14();

  registerAgentContainmentPart15();

  registerAgentContainmentPart16();
});
