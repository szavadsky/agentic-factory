import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { acquireLease, LeaseAbortedError } from "../../src/core/lease-store.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import type { TierSlotUse } from "../../src/kernel/flow-types.js";
import { createDrainController } from "../../src/kernel/signals.js";
import { acquireAgentSlot } from "../../src/kernel/turn-slots.js";
import { queuedRequest, withLeaseDb } from "../helpers/lease-process.js";
import { boundaryFixture } from "./boundary-gate-helpers.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { oneStepFlow } from "./semaphores-helpers.js";
import { outcome } from "./test-env.js";
import {
  BASE_ALIASES,
  implementerVars,
  tierRuntime,
} from "./tier-fallback-helpers.js";

const refusal = () => ({
  stop: { kind: "refusal", details: "reasoning_extraction" } as const,
});

async function runTurn(
  t: Awaited<ReturnType<typeof tierRuntime>>,
  extra: Record<string, unknown> = {},
) {
  return runAgentTurn(t.runtime, {
    target: resolveTurn(t.runtime, "implementer", "implementer"),
    cwd: t.repo.dir,
    meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
    vars: implementerVars,
    expectation: "any",
    ...extra,
  });
}

async function stopBeforeFirstCallIsCancelled(): Promise<void> {
  const t = await tierRuntime({ harness: "a", model: "ma" });
  const slots: TierSlotUse = {
    tryUseTier: async () => false,
    useTier: async () => {
      fs.writeFileSync(
        path.join(t.runtime.paths.goalDir, "STOP"),
        "stop\n",
        "utf8",
      );
    },
    currentLease: () => undefined,
  };
  const result = await runTurn(t, { tierSlots: slots });
  expect(result.record.stop).toEqual({ kind: "cancelled" });
  expect(result.outcome).toBeUndefined();
  expect(t.a.calls).toHaveLength(0);
}

async function boundaryStopBeforeFirstCallIsStoppedByFile(): Promise<void> {
  const fx = await boundaryFixture({
    tasks: [task("alpha"), task("beta", { deps: ["alpha"] })],
  });
  const original = fx.runtime.store.startRecord.bind(fx.runtime.store);
  fx.runtime.store.startRecord = async (meta) => {
    const started = await original(meta);
    if (meta.actor === "agent" && meta.step === "architect")
      fs.writeFileSync(
        path.join(fx.runtime.store.goalDir, "STOP"),
        "stop\n",
        "utf8",
      );
    return started;
  };
  const boundary = await runBoundary(fx.runtime, {
    relaunch: true,
    digest: false,
  });
  expect(boundary.stoppedByFile).toBe(true);
  expect(boundary.stop).toBeUndefined();
  expect(boundary.decision).toBe("continue");
  expect(
    fx.harness.calls.filter(
      (call) => fakeTurnIdentity(call).step === "architect",
    ),
  ).toHaveLength(0);
}

async function taskStopBeforeFirstCallReportsStopFile(): Promise<void> {
  const { repo, goal } = setupFlowRepo({
    semaphores: [
      { name: "overall", max: 1 },
      { name: "step", max: 1 },
    ],
    limits: { overallSemaphore: "overall" },
    process: oneStepFlow(["step"]),
    aliases: {
      ...BASE_ALIASES,
      researcher: { harness: "a", model: "ma" },
    },
    gates: [],
  });
  const a = new FakeHarness({ id: "a" });
  const b = new FakeHarness({ id: "b" });
  const runtime = await makeRuntime(repo, goal, { a, b });
  const original = runtime.store.startRecord.bind(runtime.store);
  runtime.store.startRecord = async (meta) => {
    const started = await original(meta);
    if (meta.actor === "agent" && meta.step === "implement")
      fs.writeFileSync(
        path.join(runtime.paths.goalDir, "STOP"),
        "stop\n",
        "utf8",
      );
    return started;
  };
  await writeTask(runtime, task("probe", { type: "fact-finder" }));
  const result = await runDispatch(runtime, { iteration: 1 });
  expect(result.reason).toBe("stop-file");
  expect(a.calls).toHaveLength(0);
  const records = await runtime.store.listRecords();
  const turnRecord = records.find(
    (record) => record.actor === "agent" && record.step === "implement",
  );
  expect(turnRecord?.stop).toEqual({ kind: "cancelled" });
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.probe?.park).toBeUndefined();
  expect(state.tasks.probe?.status).not.toBe("parked");
}

async function repairWaitsOnSessionTier(): Promise<void> {
  const { repo, goal } = setupFlowRepo({
    semaphores: [
      { name: "overall", max: 2 },
      { name: "pool-a", max: 1 },
      { name: "pool-b", max: 1 },
    ],
    limits: { overallSemaphore: "overall" },
    harnessSemaphores: { a: "pool-a", b: "pool-b" },
    aliases: {
      ...BASE_ALIASES,
      implementer: {
        harness: "a",
        model: "ma",
        fallbacks: [{ harness: "b", model: "mb" }],
      },
    },
    gates: [],
  });
  const a = new FakeHarness({ id: "a" });
  const b = new FakeHarness({ id: "b" });
  const runtime = await makeRuntime(repo, goal, { a, b });
  const turnSpec = (extra: Record<string, unknown> = {}) => ({
    target: resolveTurn(runtime, "implementer", "implementer"),
    cwd: repo.dir,
    meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
    vars: implementerVars,
    expectation: "any" as const,
    ...extra,
  });
  a.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: req.session ? "resumed" : "first" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "implement" }), fallback: true },
  );
  b.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({ ending: { ending: "integrate" }, summary: "on fallback" }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "implement" }), fallback: true },
  );
  try {
    const dbPath = path.join(repo.dir, "leases.sqlite");
    await withLeaseDb(dbPath, async () => {
      const first = await runAgentTurn(runtime, turnSpec());
      const session = first.record.session;
      if (session === undefined) throw new Error("first turn kept no session");
      const held = await acquireLease(
        {
          semaphores: [{ name: "pool-a", max: 1, declaredIn: "run.yaml" }],
          priority: 0,
          waitLimitMs: 5000,
        },
        { dbPath },
      );
      try {
        const second = runAgentTurn(runtime, turnSpec({ session }));
        await queuedRequest(dbPath, "pool-a");
        await held.release();
        const result = await second;
        expect(result.record.stop).toEqual({ kind: "done" });
        expect(result.outcome?.summary).toBe("resumed");
        expect(a.calls).toHaveLength(2);
        expect(a.calls[1]?.session).toBeDefined();
        expect(b.calls).toHaveLength(0);
      } finally {
        await held.release();
      }
    });
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function queuedFallbackAbortsOnSecondSignal(): Promise<void> {
  const t = await tierRuntime({
    harness: "a",
    model: "ma",
    fallbacks: [{ harness: "b", model: "mb", subscription: "pool-b" }],
  });
  const controller = createDrainController(() => Promise.resolve());
  t.runtime.signals = controller;
  t.a.script((req) => fakeTurnResult(req, refusal()), {
    when: whenTurn({ step: "implement" }),
    fallback: true,
  });
  t.b.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({ ending: { ending: "integrate" }, summary: "must not run" }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "implement" }), fallback: true },
  );
  const dbPath = path.join(t.repo.dir, "leases.sqlite");
  await withLeaseDb(dbPath, async () => {
    const heldB = await acquireLease(
      {
        semaphores: [{ name: "pool-b", max: 1, declaredIn: "run.yaml" }],
        priority: 0,
        waitLimitMs: 5000,
      },
      { dbPath },
    );
    try {
      const turn = runTurn(t);
      await queuedRequest(dbPath, "pool-b");
      controller.handleSignal("SIGINT");
      controller.handleSignal("SIGINT");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const raced = await Promise.race([
        turn.then((record) => ({ settled: true as const, record })),
        new Promise<{ settled: false }>((resolve) => {
          timer = setTimeout(() => resolve({ settled: false }), 3_000);
        }),
      ]).finally(() => clearTimeout(timer));
      if (!raced.settled) {
        await heldB.release();
        await turn;
      }
      expect(raced.settled).toBe(true);
      if (raced.settled) {
        expect(raced.record.record.stop).toEqual({ kind: "cancelled" });
        expect(raced.record.outcome).toBeUndefined();
      }
      expect(t.b.calls).toHaveLength(0);
    } finally {
      await heldB.release();
    }
  });
}

async function leaseTierWaitAborts(): Promise<void> {
  const t = await tierRuntime({
    harness: "a",
    model: "ma",
    fallbacks: [{ harness: "b", model: "mb", subscription: "pool-b" }],
  });
  const target = resolveTurn(t.runtime, "implementer", "implementer");
  const dbPath = path.join(t.repo.dir, "leases.sqlite");
  const controller = createDrainController(() => Promise.resolve());
  await withLeaseDb(dbPath, async () => {
    const lease = await acquireAgentSlot(t.runtime, target, []);
    expect(lease).toBeDefined();
    if (lease === undefined) throw new Error("no lease");
    const heldB = await acquireLease(
      {
        semaphores: [{ name: "pool-b", max: 1, declaredIn: "run.yaml" }],
        priority: 0,
        waitLimitMs: 5000,
      },
      { dbPath },
    );
    try {
      expect(await lease.tryUseTier(target.tiers[1]!)).toBe(false);
      const wait = lease.useTier(target.tiers[1]!, controller.signal).then(
        () => ({ kind: "done" as const }),
        (err) => ({ kind: "rejected" as const, err }),
      );
      controller.handleSignal("SIGINT");
      controller.handleSignal("SIGINT");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        wait,
        new Promise<{ kind: "timeout" }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: "timeout" }), 2_000);
        }),
      ]).finally(() => clearTimeout(timer));
      expect(outcome.kind).toBe("rejected");
      if (outcome.kind === "rejected")
        expect(outcome.err).toBeInstanceOf(LeaseAbortedError);
    } finally {
      await heldB.release();
      lease.release();
    }
  });
}

describe("fallback slot waits and stops", () => {
  it(
    "records STOP before the first call as cancelled, not unavailable quota",
    stopBeforeFirstCallIsCancelled,
  );
  it(
    "maps a boundary STOP before its first turn call to stopped-by-file",
    boundaryStopBeforeFirstCallIsStoppedByFile,
  );
  it(
    "maps a task STOP before its first call to the stop-file dispatch result",
    taskStopBeforeFirstCallReportsStopFile,
  );
  it(
    "waits on the session tier during repair when its slot is busy",
    repairWaitsOnSessionTier,
  );
  it(
    "aborts a queued fallback on the second drain signal",
    queuedFallbackAbortsOnSecondSignal,
  );
  it(
    "refuses a busy lease tier and rejects its wait when the drain signal aborts",
    leaseTierWaitAborts,
  );
});
