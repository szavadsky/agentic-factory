import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { TurnResult } from "../../src/harness/types.js";
import { formatCause } from "../../src/kernel/cause.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { TIMEOUT_SETTLE_GRACE_MS } from "../../src/kernel/flow-timeouts.js";
import { pricedRecord } from "../../src/kernel/pricing.js";
import { ensureTaskWorktree, treeSha } from "../../src/kernel/worktree.js";
import { noBound } from "../helpers/consult-bound.js";
import { causeText, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("turn failures — outcome, crash and wall-clock handling", () => {
  turnFailuresOutcomeCrashWallClockPart1();
  turnFailuresOutcomeCrashWallClockPart2();
  turnFailuresOutcomeCrashWallClockPart3();
  turnFailuresOutcomeCrashWallClockPart4();
  turnFailuresOutcomeCrashWallClockPart5();
});

async function timesOutNeverResolvingHarnessAfterPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  harness.script((req) => {
    fs.writeFileSync(path.join(req.cwd, "orphan.txt"), "before\n", "utf8");
    return new Promise<TurnResult>(() => {});
  });
  // Relaunch handlers: implement completes, review approves.
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd, "a.txt"), "a\n", "utf8");
    ctx.writeOutcome(
      outcome({ summary: "a implemented", changeSummary: "add a.txt" }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "a approved",
        verdict: "approve",
        changeSummary: "add a.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  // Run the settle grace in 50ms of real time; the production 5s grace is
  // pinned by timer-windows.test.ts.
  const graceMs = 50;
  runtime.limits.timeoutSettleGraceMs = graceMs;
  const taskFile = task("a", { scope: ["a.txt"] });
  await writeTask(runtime, taskFile);
  const wtPath = (await ensureTaskWorktree(runtime, taskFile)).path;
  const startHead = repo
    .git(["rev-parse", "HEAD"], { cwd: wtPath })
    .stdout.trim();
  const startTree = await treeSha(wtPath);

  const start = Date.now();
  const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
  const elapsed = Date.now() - start;
  expect(result.reason).toBe("infra");
  // The hung turn holds the launch for the configured 50ms grace, never the
  // 5s production one: a limit the flow ignores fails this bound.
  expect(elapsed).toBeLessThan(TIMEOUT_SETTLE_GRACE_MS);
  const records = await runtime.store.listRecords();
  const turn = records.find((r) => r.slug === "a" && r.actor === "agent");
  expect(turn?.stop?.kind).toBe("infra");
  if (turn?.stop?.kind === "infra") {
    expect(turn.stop.cause).toBe("timeout");
  }
  expect(turn?.commit).toBeUndefined();
  expect(turn?.tree).toBeUndefined();
  // No commit carries the orphan's writes: the task branch never moved.
  expect(repo.git(["rev-parse", "factory-task/demo/a"]).stdout.trim()).toBe(
    startHead,
  );
  // The worktree is back at the step's start tree.
  expect(await treeSha(wtPath)).toBe(startTree);

  return { runtime, wtPath };
}

async function timesOutNeverResolvingHarnessAfterPart2(
  scope: Awaited<ReturnType<typeof timesOutNeverResolvingHarnessAfterPart1>>,
) {
  const { wtPath, runtime } = scope;
  expect(fs.existsSync(path.join(wtPath, "orphan.txt"))).toBe(false);

  // The launch moves on: a relaunch redispatches and merges the task. The
  // hung turn's 30ms bound is a test accelerator, not a contract: a turn
  // merely slowed by a loaded runner (macOS CI) would trip it and take a
  // path this scenario never scripted. The relaunch keeps the production
  // 5-minute bound so only turns that really hang can ever time out.
  runtime.limits.turnMinutes = 5;
  const second = await runDispatch(runtime, { ...noBound, iteration: 2 });
  expect(second.reason).toBe("boundary");
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  expect(state.tasks.a!.status).toBe("merged");
}

function turnFailuresOutcomeCrashWallClockPart1() {
  it("times out a never-resolving harness after the bound plus grace and moves the launch on", async () => {
    // 30ms bound; the handler writes, then ignores the bound and never resolves.
    const { repo, goal } = setupFlowRepo({
      limits: { turnMinutes: 0.0005 },
    });
    try {
      const scope1 = await timesOutNeverResolvingHarnessAfterPart1(repo, goal);
      await timesOutNeverResolvingHarnessAfterPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("aborts the harness turn when the wall bound fires", async () => {
    const { repo, goal } = setupFlowRepo({
      limits: { turnMinutes: 0.0005 },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      let observed: AbortSignal | undefined;
      harness.script(async (req) => {
        observed = req.signal;
        await new Promise((resolve) => setTimeout(resolve, 200));
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("a", { scope: ["a.txt"] }));

      await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(observed?.aborted).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function turnFailuresOutcomeCrashWallClockPart2() {
  it("leaves the signal alone when the turn resolves before the bound", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "a implemented" }));
        return fakeTurnResult(req);
      });
      scriptStallLeave(harness, ["a"]);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("a", { scope: ["a.txt"] }));

      await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(harness.calls[0]?.signal).toBeDefined();
      expect(harness.calls[0]?.signal?.aborted).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("stops an iteration at the wall bound set by limits.iterationMinutes before dispatching anything", async () => {
    // ~0.06ms rounds to 0: the bound is already reached when the loop first reads the clock.
    const { repo, goal } = setupFlowRepo({
      limits: { iterationMinutes: 0.000001 },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      expect(runtime.limits.iterationWallMs).toBe(0);
      await writeTask(runtime, task("a", { scope: ["a.txt"] }));

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(result.reason).toBe("drained");
      expect(causeText(result.cause)).toContain("wall limit");
      expect(harness.calls).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function turnFailuresOutcomeCrashWallClockPart3() {
  it("bounds a task turn at the task file's turnMinutes", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      let seen: { wallMs: number } | undefined;
      harness.script(
        (req, ctx) => {
          seen = req.timeouts;
          fs.writeFileSync(path.join(req.cwd!, "a.txt"), "a\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "a implemented", changeSummary: "add a.txt" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "a approved",
              verdict: "approve",
              changeSummary: "add a.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "review" }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(
        runtime,
        task("a", { scope: ["a.txt"], turnMinutes: 30 }),
      );

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(result.reason).toBe("boundary");
      expect(seen?.wallMs).toBe(30 * 60_000);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function turnFailuresOutcomeCrashWallClockPart4() {
  it("still caps the task file's turnMinutes at the run's turnMinutes", async () => {
    const { repo, goal } = setupFlowRepo({
      limits: { turnMinutes: 5 },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      let seen: { wallMs: number } | undefined;
      harness.script(
        (req, ctx) => {
          seen = req.timeouts;
          fs.writeFileSync(path.join(req.cwd!, "a.txt"), "a\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "a implemented", changeSummary: "add a.txt" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "a approved",
              verdict: "approve",
              changeSummary: "add a.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "review" }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(
        runtime,
        task("a", { scope: ["a.txt"], turnMinutes: 30 }),
      );

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(result.reason).toBe("boundary");
      expect(seen?.wallMs).toBe(5 * 60_000);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function turnFailuresOutcomeCrashWallClockPart5() {
  it("records streamed usage and attempts when a hanging turn is killed at the wall bound", async () => {
    const { repo, goal } = setupFlowRepo({
      limits: { turnMinutes: 0.0005 },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        ctx.streamAttempt({
          model: req.model,
          stop: { kind: "infra", cause: "rate" },
          usage: { in: 100, out: 25, costUsd: 0.01 },
        });
        ctx.streamUsage({ in: 250, out: 60, cacheRead: 40, costUsd: 0.03 });
        return new Promise<TurnResult>(() => {});
      });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      runtime.limits.timeoutSettleGraceMs = 50;
      await writeTask(runtime, task("a", { scope: ["a.txt"] }));

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(result.reason).toBe("infra");
      const records = await runtime.store.listRecords();
      const turn = records.find((r) => r.slug === "a" && r.actor === "agent");
      expect(turn?.stop?.kind).toBe("infra");
      if (turn?.stop?.kind === "infra") {
        expect(turn.stop.cause).toBe("timeout");
      }
      expect(turn?.usage?.in).toBe(250);
      expect(turn?.usage?.out).toBe(60);
      expect(turn?.usage?.cacheRead).toBe(40);
      expect(turn?.usage?.costUsd).toBe(0.03);
      expect(turn?.attempts).toHaveLength(2);
      expect(turn?.attempts?.[0]).toMatchObject({
        harness: "fake",
        stop: { kind: "infra", cause: "rate" },
        usage: { in: 100, out: 25, costUsd: 0.01 },
      });
      expect(turn?.attempts?.[1]).toMatchObject({
        harness: "fake",
        stop: { kind: "infra", cause: "timeout" },
        usage: { in: 250, out: 60, cacheRead: 40, costUsd: 0.03 },
      });
      const total = pricedRecord(turn!, {});
      expect(total.usage.in).toBe(350);
      expect(total.usage.out).toBe(85);
      expect(total.usage.cacheRead).toBe(40);
      expect(total.usage.costUsd).toBeCloseTo(0.04, 10);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}
