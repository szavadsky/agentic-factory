import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { commitAll } from "../../src/core/git/commit.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { recordOwnerIsLive, recoverLaunch } from "../../src/kernel/recovery.js";
import type { OwnerLivenessOs } from "../../src/kernel/recovery-types.js";
import { resolvePlan } from "../../src/kernel/plan-file.js";
import { storePendingTurnSnapshot } from "../../src/kernel/pm/turn-snapshot.js";
import { backfillSummaries } from "../../src/kernel/summary.js";
import { ensureTaskWorktree, treeSha } from "../../src/kernel/worktree.js";
import { recordStart, task } from "./helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

describe("script-step recovery", () => {
  recoveryRerunsChecksTest();
  recoverySealsRecordTest();
  recoverySealsDeclaredOutcomeTest();
  recoveryKeepsSealedCacheTest();
  summaryBackfillCheapCheckTest();
  summaryBackfillHighSeqTest();
  pendingPmSnapshotRecoveryTest();
  malformedPendingPmSnapshotTest();
  ownerLivenessTest();
  liveOwnerRecoveryTest();
});

function recoveryRerunsChecksTest(): void {
  it("re-runs branch checks when an implement turn ended without a checks record", async () => {
    const taskFile = task("task", { scope: ["task.txt"] });
    await runDispatchScenario({
      tasks: [taskFile],
      script: (harness) => {
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "approved",
              verdict: "approve",
              changeSummary: "approved",
            }),
          );
          return fakeTurnResult(req);
        });
      },
      prime: async (runtime) => {
        const ensured = await ensureTaskWorktree(runtime, taskFile);
        if (ensured.error) throw new Error(ensured.error);
        fs.writeFileSync(path.join(ensured.path, "task.txt"), "task\n", "utf8");
        const commit = await commitAll(runtime.repo, ensured.path, "task work");
        if (!commit) throw new Error("no commit");
        await runtime.store.appendRecord(
          recordStart({
            slug: "task",
            step: "implement",
            base: ensured.startPoint,
          }),
          {
            commit,
            tree: await treeSha(ensured.path),
            outcome: outcome({
              ending: { ending: "integrate" },
              summary: "implemented",
            }),
          },
        );
      },
      assert: ({ dispatch, records, state, repo }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("merged");
        expect(
          records.filter((r) => r.slug === "task" && r.step === "checks")
            .length,
        ).toBe(1);
        expect(repo.git(["show", "factory/demo:task.txt"]).stdout.trim()).toBe(
          "task",
        );
      },
    });
  });
}

function recoverySealsRecordTest(): void {
  it("seals the interrupted record it closes", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const legacy = await runtime.store.startRecord(
        recordStart({ slug: "old", step: "review" }),
      );
      await legacy.finish({
        ok: true,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "old",
          verdict: "approve",
        }),
      });
      // A record closed before the kernel sealed them read-only.
      fs.chmodSync(legacy.outcomePath, 0o644);
      const turn = await runtime.store.startRecord(
        recordStart({ slug: "task", step: "implement" }),
      );
      const mode = (name: string): number =>
        fs.statSync(path.join(turn.dir, name)).mode & 0o777;
      // Windows maps only the write bit: a fresh file reports 0o666, never 0o644.
      // The sealed 0o444 assertions below still hold (the read-only attribute).
      if (process.platform !== "win32") {
        expect(mode("started.yaml")).toBe(0o644);
      }

      expect(await recoverLaunch(runtime)).toBe(1);

      expect(mode("started.yaml")).toBe(0o444);
      expect(mode("end.yaml")).toBe(0o444);
      expect(fs.statSync(legacy.outcomePath).mode & 0o777).toBe(0o444);
      expect(fs.existsSync(turn.outcomePath)).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function recoverySealsDeclaredOutcomeTest(): void {
  it("seals a deep declared outcome the crash left behind", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const turn = await runtime.store.startRecord(
        recordStart({
          slug: "task",
          step: "qa",
          outcomePath: "a/b/c/qa.yaml",
        }),
      );
      const declared = path.join(turn.dir, "a", "b", "c", "qa.yaml");
      expect(turn.outcomePath).toBe(declared);
      // The default outcome path must not exist: a seal reading it would leave
      // the declared file writable and this test red.
      expect(fs.existsSync(path.join(turn.dir, "outcome", "qa.yaml"))).toBe(
        false,
      );
      fs.writeFileSync(
        declared,
        "ending:\n  ending: integrate\nsummary: crashed after delivery\nconcerns: []\nforward: []\n",
        "utf8",
      );
      fs.chmodSync(declared, 0o644);

      expect(await recoverLaunch(runtime)).toBe(1);

      expect(fs.statSync(declared).mode & 0o777).toBe(0o444);
      expect(
        fs.statSync(path.join(turn.dir, "started.yaml")).mode & 0o777,
      ).toBe(0o444);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function recoveryKeepsSealedCacheTest(): void {
  it("leaves already-sealed ended records untouched and cached", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await runtime.store.appendRecord(
        recordStart({ slug: "done", step: "implement", iteration: 1 }),
        {
          ok: true,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "done",
          }),
        },
      );
      await runtime.store.iterations.write(1, "summary.md", "summary\\n");
      const before = await runtime.store.listRecords();
      const target = before.find((record) => record.slug === "done");
      if (target === undefined) throw new Error("record missing");
      const dirPrefix = `${path.resolve(runtime.store.records.dir(target))}${path.sep}`;
      const chmod = spyOn(fs.promises, "chmod");
      try {
        expect(await recoverLaunch(runtime)).toBe(0);
        expect(
          chmod.mock.calls.filter(([file]) =>
            path.resolve(String(file)).startsWith(dirPrefix),
          ),
        ).toHaveLength(0);
      } finally {
        chmod.mockRestore();
      }
      const after = await runtime.store.listRecords();
      expect(after.find((record) => record.seq === target.seq)).toBe(target);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function summaryBackfillCheapCheckTest(): void {
  it("skips full record/task/plan reads when every summary exists and backfills a missing one", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await runtime.store.appendRecord(
        recordStart({ slug: "a", step: "implement", iteration: 1 }),
        {
          ok: true,
          outcome: outcome({ ending: { ending: "integrate" }, summary: "a" }),
        },
      );
      await runtime.store.appendRecord(
        recordStart({ slug: "b", step: "implement", iteration: 2 }),
        {
          ok: true,
          outcome: outcome({ ending: { ending: "integrate" }, summary: "b" }),
        },
      );
      for (const dir of ["04322-i9-plancheck-r1", "04323-i9-plancheck-r1"]) {
        fs.mkdirSync(path.join(runtime.store.recordsDir, dir), {
          recursive: true,
        });
      }
      expect(await runtime.store.records.maxIteration()).toBe(9);
      for (let iteration = 1; iteration <= 9; iteration++) {
        await runtime.store.iterations.write(
          iteration,
          "summary.md",
          `sentinel ${iteration}\\n`,
        );
      }
      const assertBackfillIsCheap = async () => {
        const listRecords = spyOn(runtime.store, "listRecords");
        const listTasks = spyOn(runtime.store, "listTasks");
        const readPlan = spyOn(runtime.store.plans, "read");
        try {
          await backfillSummaries(runtime);
          expect(listRecords).not.toHaveBeenCalled();
          expect(listTasks).not.toHaveBeenCalled();
          expect(readPlan).not.toHaveBeenCalled();
        } finally {
          listRecords.mockRestore();
          listTasks.mockRestore();
          readPlan.mockRestore();
        }
      };
      await assertBackfillIsCheap();
      fs.rmSync(runtime.store.iterations.path(2, "summary.md"));
      await backfillSummaries(runtime);
      expect(
        await runtime.store.iterations.read(2, "summary.md"),
      ).not.toBeNull();
      expect(await runtime.store.iterations.read(2, "summary.md")).not.toBe(
        "sentinel 2\\n",
      );
      expect(await runtime.store.iterations.read(1, "summary.md")).toBe(
        "sentinel 1\\n",
      );
      expect(await runtime.store.iterations.read(9, "summary.md")).toBe(
        "sentinel 9\\n",
      );
      await assertBackfillIsCheap();
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function makeFakeOwnerLivenessOs(
  overrides: {
    alive?: boolean;
    bootId?: string;
    processStartTime?: string;
  } = {},
) {
  const bootId = overrides.bootId ?? "b1";
  const processStartTime = overrides.processStartTime ?? "t1";
  const alive = overrides.alive ?? true;
  return {
    isProcessAlive: (_pid: number) => alive,
    processStartTime: (_pid: number) => processStartTime,
    bootId: () => bootId,
  };
}

function ownerLivenessTest(): void {
  it("proves a stamped owner live only on alive pid, same boot and same start token", () => {
    const owner = { pid: 424242, bootId: "b1", processStartTime: "t1" };
    expect(recordOwnerIsLive(owner, makeFakeOwnerLivenessOs())).toBe(true);
    expect(
      recordOwnerIsLive(owner, makeFakeOwnerLivenessOs({ alive: false })),
    ).toBe(false);
    expect(
      recordOwnerIsLive(owner, makeFakeOwnerLivenessOs({ bootId: "b2" })),
    ).toBe(false);
    expect(
      recordOwnerIsLive(
        owner,
        makeFakeOwnerLivenessOs({ processStartTime: "t2" }),
      ),
    ).toBe(false);
    expect(recordOwnerIsLive(owner, makeFakeOwnerLivenessOs(), owner.pid)).toBe(
      false,
    );
    expect(
      recordOwnerIsLive(
        { pid: 424242, bootId: "b1" },
        makeFakeOwnerLivenessOs(),
      ),
    ).toBe(true);
    expect(recordOwnerIsLive({ pid: 424242 }, makeFakeOwnerLivenessOs())).toBe(
      false,
    );
    expect(recordOwnerIsLive(undefined, makeFakeOwnerLivenessOs())).toBe(false);
  });
}

function liveOwnerRecoveryTest(): void {
  it("leaves a live owner's record open and seals a dead owner's", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const turn = await runtime.store.startRecord(
        recordStart({
          slug: "task",
          step: "implement",
          owner: {
            launchId: "other-launch",
            pid: 424242,
            host: "other-host",
            bootId: "boot-1",
            processStartTime: "start-1",
          },
        }),
      );
      const liveOs: OwnerLivenessOs = makeFakeOwnerLivenessOs({
        bootId: "boot-1",
        processStartTime: "start-1",
      });
      expect(await recoverLaunch(runtime, liveOs)).toBe(0);
      expect(fs.existsSync(path.join(turn.dir, "end.yaml"))).toBe(false);
      const deadOs: OwnerLivenessOs = makeFakeOwnerLivenessOs({
        alive: false,
        bootId: "boot-1",
        processStartTime: "start-1",
      });
      expect(await recoverLaunch(runtime, deadOs)).toBe(1);
      expect(fs.existsSync(path.join(turn.dir, "end.yaml"))).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function summaryBackfillHighSeqTest(): void {
  it("skips the record scan when a high-iteration record dir exists and summaries 1..9 exist", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      fs.mkdirSync(
        path.join(runtime.store.recordsDir, "04322-i9-plancheck-r1"),
        { recursive: true },
      );
      for (let n = 1; n <= 9; n += 1) {
        await runtime.store.iterations.write(n, "summary.md", `summary ${n}\n`);
      }
      expect(await runtime.store.records.maxIteration()).toBe(9);
      const list = spyOn(runtime.store, "listRecords");
      try {
        await backfillSummaries(runtime);
        expect(list).not.toHaveBeenCalled();
      } finally {
        list.mockRestore();
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function pendingPmSnapshotRecoveryTest(): void {
  it("restores the pending PM snapshot for an unended pm record and discards it for an ended one", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const goalPlan = resolvePlan(runtime.store.goalDir, { kind: "goal" });
      await runtime.store.tasks.writeText("task-a", "before\n");
      await runtime.store.plans.write({ kind: "goal" }, "plan before\n");
      const snapshot = {
        plans: [{ plan: goalPlan, exists: true, text: "plan before\n" }],
        tasks: new Map([["task-a", "before\n"]]),
      };
      await runtime.store.startRecord(
        recordStart({ step: "pm", iteration: 1, round: 1 }),
      );
      await storePendingTurnSnapshot(
        runtime,
        { iteration: 1, round: 1, scope: { kind: "goal" } },
        snapshot,
      );
      await runtime.store.tasks.writeText("task-a", "tentative\n");
      await runtime.store.tasks.writeText("task-b", "tentative\n");
      await runtime.store.plans.write({ kind: "goal" }, "plan tentative\n");

      expect(await recoverLaunch(runtime)).toBe(1);

      expect(fs.readFileSync(runtime.store.tasks.path("task-a"), "utf8")).toBe(
        "before\n",
      );
      expect(fs.existsSync(runtime.store.tasks.path("task-b"))).toBe(false);
      expect(fs.readFileSync(goalPlan.path, "utf8")).toBe("plan before\n");
      expect(
        fs
          .readdirSync(path.join(runtime.store.recordsDir, "pm-snapshots"))
          .filter((name) => name.startsWith("pending-")),
      ).toHaveLength(0);

      const endedTurn = await runtime.store.startRecord(
        recordStart({ step: "pm", iteration: 1, round: 2 }),
      );
      await endedTurn.finish({
        ok: true,
        outcome: outcome({ summary: "pm done" }),
      });
      await storePendingTurnSnapshot(
        runtime,
        { iteration: 1, round: 2, scope: { kind: "goal" } },
        snapshot,
      );
      await runtime.store.tasks.writeText("task-a", "tentative2\n");

      await recoverLaunch(runtime);

      expect(fs.readFileSync(runtime.store.tasks.path("task-a"), "utf8")).toBe(
        "tentative2\n",
      );
      expect(
        fs
          .readdirSync(path.join(runtime.store.recordsDir, "pm-snapshots"))
          .filter((name) => name.startsWith("pending-")),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function malformedPendingPmSnapshotTest(): void {
  it("clears unreadable and malformed pending PM snapshots without restoring or throwing", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await runtime.store.tasks.writeText("task-a", "tentative\n");
      const snapshotDir = path.join(runtime.store.recordsDir, "pm-snapshots");
      fs.mkdirSync(snapshotDir, { recursive: true });
      fs.writeFileSync(
        path.join(snapshotDir, "pending-i1-r1-goal.json"),
        "{ torn",
        "utf8",
      );
      fs.writeFileSync(
        path.join(snapshotDir, "pending-i1-r2-goal.json"),
        JSON.stringify({
          iteration: 1,
          round: 2,
          scope: { kind: "goal" },
          plans: [{ scope: { kind: "epic" }, exists: true, text: "x\n" }],
          tasks: { "task-a": "before\n" },
        }),
        "utf8",
      );
      await runtime.store.startRecord(
        recordStart({ step: "pm", iteration: 1, round: 2 }),
      );

      expect(await recoverLaunch(runtime)).toBe(1);

      expect(fs.readFileSync(runtime.store.tasks.path("task-a"), "utf8")).toBe(
        "tentative\n",
      );
      expect(
        fs.existsSync(
          path.join(runtime.store.goalDir, "epics", "undefined.md"),
        ),
      ).toBe(false);
      expect(
        fs
          .readdirSync(path.join(runtime.store.recordsDir, "pm-snapshots"))
          .filter((name) => name.startsWith("pending-")),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}
