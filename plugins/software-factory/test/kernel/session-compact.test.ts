import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import {
  type CompactResult,
  portable,
  type SessionRef,
} from "../../src/harness/types.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import {
  followUpSession,
  type TurnTarget,
} from "../../src/kernel/flow-context.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { scriptFix } from "./e2e-helpers.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptStallLeave,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

/** A harness whose compaction backend is down; every other behaviour is the fake's. */
class FailingCompactHarness extends FakeHarness {
  attempted: string[] = [];

  override async compact(ref: SessionRef): Promise<CompactResult> {
    this.attempted.push(ref.id);
    throw new Error("compact backend down");
  }
}

function registerEndOfTurnCompactionPart1(): void {
  it("does not compact a turn that ends in an infra stop", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script((req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "timeout" } }),
        );
      },
      assert: ({ harness, dispatch, records }) => {
        expect(dispatch.reason).toBe("infra");
        expect(harness.compactions).toHaveLength(0);
        const record = records.find((r) => r.step === "implement")!;
        expect(record.session?.compacted).toBe(false);
      },
    });
  });
}

function registerEndOfTurnCompactionPart2(): void {
  it("does not compact a turn that ends in a refusal", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script((req) =>
          fakeTurnResult(req, {
            stop: { kind: "refusal", details: "content policy" },
          }),
        );
        scriptStallLeave(harness, ["task"]);
      },
      assert: ({ harness, records }) => {
        expect(harness.compactions).toHaveLength(0);
        const record = records.find((r) => r.step === "implement")!;
        expect(record.session?.compacted).toBe(false);
      },
    });
  });
}

function registerEndOfTurnCompactionPart3(): void {
  it("keeps the uncompacted ref when compaction fails and still resumes it", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FailingCompactHarness({ id: "fake" });
      scriptFix(harness);

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("task", { scope: ["task.txt"] }));
      await runDispatch(runtime, { iteration: 1 });
      // Every task turn that can be reused compacts; the final review needs no
      // new compaction, and every stored ref stays uncompacted when compaction
      // fails.
      const records = await runtime.store.listRecords();
      const taskSessionIds = new Set(
        records
          .filter((r) => r.slug === "task" && r.actor === "agent" && r.session)
          .map((r) => r.session!.id),
      );
      expect(
        harness.attempted.filter((id) => taskSessionIds.has(id)),
      ).toHaveLength(5);
      const implement = records
        .filter((r) => r.slug === "task" && r.step === "implement")
        .sort((a, b) => a.seq - b.seq);
      const review = records
        .filter((r) => r.slug === "task" && r.step === "review")
        .sort((a, b) => a.seq - b.seq);
      expect(implement.map((r) => r.session?.compacted)).toEqual([
        false,
        false,
      ]);
      expect(review.map((r) => r.session?.compacted)).toEqual([false, false]);
      // The failed compaction cost no session: the implement fix and the
      // second review still resume their step's first session.
      expect(harness.calls[3]!.session?.id).toBe(implement[0]!.session?.id);
      expect(harness.calls[3]!.session?.compacted).toBe(false);
      expect(harness.calls[5]!.session?.id).toBe(review[0]!.session?.id);
      expect(harness.calls[5]!.session?.compacted).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerEndOfTurnCompactionPart4(): void {
  it("does not compact or precondition a resume on a harness that cannot compact", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({
        id: "fake",
        caps: { compact: "none" },
      });
      scriptFix(harness);

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("task", { scope: ["task.txt"] }));
      await runDispatch(runtime, { iteration: 1 });

      expect(harness.compactions).toHaveLength(0);
      const implement = (await runtime.store.listRecords())
        .filter((r) => r.slug === "task" && r.step === "implement")
        .sort((a, b) => a.seq - b.seq);
      expect(implement.map((r) => r.session?.compacted)).toEqual([
        false,
        false,
      ]);
      expect(harness.calls[3]!.session?.id).toBe(implement[0]!.session?.id);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerEndOfTurnCompactionPart5(): void {
  it("skips a compaction whose turn outlived the cache TTL", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "v1",
            changeSummary: "add task.txt",
          }),
        );
        const result = fakeTurnResult(req);
        // A turn longer than the TTL ends with a cold cache: compacting it
        // would pay full input price for the transcript it was meant to trim.
        result.session = {
          harness: "fake",
          id: "stale-session",
          cwd: req.cwd!,
          model: req.model,
          lastRequestStartedAt: new Date(
            Date.now() - 10 * 60_000,
          ).toISOString(),
          retentionTier: "short",
          compacted: false,
        };
        return result;
      });
      harness.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "approved",
            verdict: "approve",
            changeSummary: "add task.txt",
          }),
        );
        return fakeTurnResult(req);
      });

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("task", { scope: ["task.txt"] }));
      await runDispatch(runtime, { iteration: 1 });

      const records = await runtime.store.listRecords();
      const implement = records.find(
        (r) => r.slug === "task" && r.step === "implement",
      )!;
      const qa = records.find((r) => r.slug === "task" && r.step === "qa")!;
      const review = records.find(
        (r) => r.slug === "task" && r.step === "review",
      )!;
      const taskSessionIds = new Set(
        records
          .filter((r) => r.slug === "task" && r.actor === "agent" && r.session)
          .map((r) => r.session!.id),
      );
      const taskCompactions = harness.compactions
        .map((c) => c.id)
        .filter((id) => taskSessionIds.has(id));
      expect(taskCompactions).toHaveLength(1);
      expect(taskCompactions).not.toContain("stale-session");
      expect(taskCompactions).toEqual([qa.session!.id]);
      expect(implement.session?.compacted).toBe(false);
      expect(implement.compactUsage).toBeUndefined();
      expect(qa.session?.compacted).toBe(true);
      expect(review.session?.compacted).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerSessionPortabilityPart1(): void {
  it("admits only same-harness resume edges when none are declared", () => {
    expect(portable("worker", "worker")).toBe(true);
    expect(portable("worker", "agent-c")).toBe(false);
  });

  it("admits a declared edge in its direction only", () => {
    const edges = [{ from: "agent-c", to: "worker" }];
    expect(portable("agent-c", "worker", edges)).toBe(true);
    expect(portable("worker", "agent-c", edges)).toBe(false);
    expect(portable("worker", "worker", edges)).toBe(true);
  });
}

/** Implement and approve on `fake`, returning the compacted session to resume. */
async function resumesRecordingHarnessPart1() {
  const { repo, goal } = setupFlowRepo();
  try {
    const fake = new FakeHarness({ id: "fake" });
    fake.script((req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "task.txt"), "done\n", "utf8");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "implemented",
          changeSummary: "add task.txt",
        }),
      );
      return fakeTurnResult(req);
    });
    fake.script((req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "approved",
          verdict: "approve",
          changeSummary: "add task.txt",
        }),
      );
      return fakeTurnResult(req);
    });
    const other = new FakeHarness({ id: "other" });
    const runtime = await makeRuntime(repo, goal, { fake, other });
    await writeTask(runtime, task("task", { scope: ["task.txt"] }));
    await runDispatch(runtime, { iteration: 1 });

    const records = await runtime.store.listRecords();
    const taskFile = (await runtime.store.listTasks()).find(
      (t) => t.slug === "task",
    )!;
    const worktree = (await ensureTaskWorktree(runtime, taskFile)).path;
    const recorded = records.find(
      (r) => r.slug === "task" && r.step === "implement",
    )!.session!;
    expect(recorded.compacted).toBe(true);

    return {
      repo,
      runtime,
      taskFile,
      records,
      worktree,
      recorded,
      fake,
      other,
    };
  } catch (error) {
    cleanupFlowRepo(repo);
    throw error;
  }
}

/** Resume on the recording harness, refuse a harness switch, then admit a declared edge. */
async function resumesRecordingHarnessPart2(
  scope: Awaited<ReturnType<typeof resumesRecordingHarnessPart1>>,
) {
  const { runtime, taskFile, records, worktree, recorded, fake, other } = scope;
  try {
    const model = { id: runtime.configs.run.aliases.implementer!.model };
    const target = (harness: FakeHarness): TurnTarget => ({
      prompt: "implementer",
      alias: "implementer",
      harness,
      model,
      tiers: [{ harness, model }],
      tierOffset: 0,
    });
    const resumed = await followUpSession(
      runtime,
      taskFile,
      target(fake),
      "implement",
      { iteration: 1, round: 1 },
      records,
      worktree,
    );
    expect(resumed?.id).toBe(recorded.id);

    // A harness switch on the same alias.
    runtime.configs.run.aliases.implementer!.harness = "other";
    expect(
      await followUpSession(
        runtime,
        taskFile,
        target(other),
        "implement",
        { iteration: 1, round: 1 },
        records,
        worktree,
      ),
    ).toBeUndefined();

    // A declared edge admits that crossing; the session resumes.
    runtime.configs.run.portability = [{ from: "fake", to: "other" }];
    expect(
      (
        await followUpSession(
          runtime,
          taskFile,
          target(other),
          "implement",
          { iteration: 1, round: 1 },
          records,
          worktree,
        )
      )?.id,
    ).toBe(recorded.id);
  } finally {
    cleanupFlowRepo(scope.repo);
  }
}

function registerSessionPortabilityPart2(): void {
  it("resumes the recording harness and refuses a session the alias no longer routes to", async () => {
    const scope1 = await resumesRecordingHarnessPart1();
    await resumesRecordingHarnessPart2(scope1);
  });
}

describe("session portability", () => {
  registerSessionPortabilityPart1();

  registerSessionPortabilityPart2();
});

describe("end-of-turn compaction", () => {
  registerEndOfTurnCompactionPart1();

  registerEndOfTurnCompactionPart2();

  registerEndOfTurnCompactionPart3();

  registerEndOfTurnCompactionPart4();

  registerEndOfTurnCompactionPart5();
});
