import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { acquireLease } from "../../src/core/lease-store.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import type { TierSlotUse } from "../../src/kernel/flow-types.js";
import {
  acquireAgentSlot,
  availableAgentTier,
} from "../../src/kernel/turn-slots.js";
import { leaseHeldCount } from "../helpers/lease-holds.js";
import { withLeaseDb } from "../helpers/lease-process.js";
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

async function slotTurn(
  t: Awaited<ReturnType<typeof tierRuntime>>,
  tierSlots: TierSlotUse,
) {
  return runAgentTurn(t.runtime, {
    target: resolveTurn(t.runtime, "implementer", "implementer"),
    cwd: t.repo.dir,
    meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
    vars: implementerVars,
    expectation: "any",
    tierSlots,
  });
}

function scriptFallbackOutcomes(
  t: Awaited<ReturnType<typeof tierRuntime>>,
): void {
  t.a.script(
    (req, ctx) => {
      const model = req.model.id;
      if (model === "mb" || model === "mc") {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: `done on ${model}`,
          }),
        );
        return fakeTurnResult(req);
      }
      return fakeTurnResult(req, refusal());
    },
    { when: whenTurn({ step: "implement" }), fallback: true },
  );
}

async function reloadKeepsSnapshotBounds(): Promise<void> {
  const t = await tierRuntime({
    harness: "a",
    model: "ma",
    subscription: "pool-x",
  });
  const dbPath = path.join(t.repo.dir, "leases.sqlite");
  const target = resolveTurn(t.runtime, "implementer", "implementer");
  await withLeaseDb(dbPath, async () => {
    const lease = await acquireAgentSlot(t.runtime, target, []);
    expect(lease).toBeDefined();
    if (lease === undefined) throw new Error("no lease");
    expect(leaseHeldCount(dbPath, "overall")).toBe(1);
    expect(leaseHeldCount(dbPath, "pool-x")).toBe(1);
    if (t.runtime.configs.run?.limits !== undefined)
      t.runtime.configs.run.limits.overallSemaphore = "pool-x";
    await lease.useTier(lease.target.tiers[0]!);
    expect(leaseHeldCount(dbPath, "overall")).toBe(1);
    expect(leaseHeldCount(dbPath, "pool-x")).toBe(1);
    lease.release();
    expect(leaseHeldCount(dbPath, "overall")).toBe(0);
    expect(leaseHeldCount(dbPath, "pool-x")).toBe(0);
  });
}

async function overlappingNamesDoNotDeadlock(): Promise<void> {
  const { repo, goal } = setupFlowRepo({
    git: false,
    semaphores: [
      { name: "X", max: 1 },
      { name: "Y", max: 1 },
    ],
    limits: {},
    aliases: {
      ...BASE_ALIASES,
      "impl-x": {
        harness: "a",
        model: "ma",
        subscription: "X",
        fallbacks: [{ harness: "b", model: "mb", subscription: "Y" }],
      },
      "impl-y": {
        harness: "b",
        model: "mb",
        subscription: "Y",
        fallbacks: [{ harness: "a", model: "ma", subscription: "X" }],
      },
    },
  });
  const a = new FakeHarness({ id: "a" });
  const b = new FakeHarness({ id: "b" });
  const runtime = await makeRuntime(
    repo,
    goal,
    { a, b },
    { prepareIntegrationCheckout: false },
  );
  const dbPath = path.join(repo.dir, "leases.sqlite");
  let leaseX: Awaited<ReturnType<typeof acquireAgentSlot>>;
  let leaseY: Awaited<ReturnType<typeof acquireAgentSlot>>;
  try {
    await withLeaseDb(dbPath, async () => {
      leaseX = await acquireAgentSlot(
        runtime,
        resolveTurn(runtime, "implementer", "impl-x"),
        ["X"],
      );
      leaseY = await acquireAgentSlot(
        runtime,
        resolveTurn(runtime, "implementer", "impl-y"),
        ["Y"],
      );
      expect(leaseX).toBeDefined();
      expect(leaseY).toBeDefined();
      if (leaseX === undefined || leaseY === undefined)
        throw new Error("missing lease");
      const pX = leaseX.useTier(leaseX.target.tiers[1]!);
      const pY = leaseY.useTier(leaseY.target.tiers[1]!);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const winner = await Promise.race([
        pX.then(() => "x" as const),
        pY.then(() => "y" as const),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("circular fallback wait")),
            2_000,
          );
        }),
      ]).finally(() => clearTimeout(timer));
      expect(leaseHeldCount(dbPath, "X")).toBe(1);
      expect(leaseHeldCount(dbPath, "Y")).toBe(1);
      if (winner === "x") {
        leaseX.release();
        await pY;
        leaseY.release();
      } else {
        leaseY.release();
        await pX;
        leaseX.release();
      }
      expect(leaseHeldCount(dbPath, "X")).toBe(0);
      expect(leaseHeldCount(dbPath, "Y")).toBe(0);
    });
  } finally {
    leaseX?.release();
    leaseY?.release();
    cleanupFlowRepo(repo);
  }
}

async function skipsPoolLatchedWhileWaiting(): Promise<void> {
  const t = await tierRuntime({
    harness: "a",
    model: "ma",
    fallbacks: [{ model: "mb", subscription: "pool-b" }],
  });
  scriptFallbackOutcomes(t);
  let releaseWait!: () => void;
  const wait = new Promise<void>((resolve) => {
    releaseWait = resolve;
  });
  let enteredWait!: () => void;
  const waiting = new Promise<void>((resolve) => {
    enteredWait = resolve;
  });
  const slots: TierSlotUse = {
    tryUseTier: async (tier) => tier.subscription !== "pool-b",
    useTier: async (tier) => {
      if (tier.subscription !== "pool-b") return;
      enteredWait();
      await wait;
    },
    currentLease: () => undefined,
  };
  const turn = slotTurn(t, slots);
  await waiting;
  t.runtime.exhaustedPools.set("pool-b", {
    resetAt: Date.now() + 60_000,
  });
  releaseWait();
  const result = await turn;
  expect(result.record.stop).toEqual(refusal().stop);
  expect(t.a.calls.filter((call) => call.model.id === "mb")).toHaveLength(0);
}

async function triesLaterFallbackBeforeWaiting(): Promise<void> {
  const t = await tierRuntime({
    harness: "a",
    model: "ma",
    fallbacks: [
      { model: "mb", subscription: "pool-b" },
      { model: "mc", subscription: "pool-c" },
    ],
  });
  scriptFallbackOutcomes(t);
  const slots: TierSlotUse = {
    tryUseTier: async (tier) =>
      tier.model.id === "ma" || tier.model.id === "mc",
    useTier: async () => {
      throw new Error("queued on a capped fallback while a later leg was free");
    },
    currentLease: () => undefined,
  };
  const result = await slotTurn(t, slots);
  expect(result.record.model).toEqual({ id: "mc" });
  expect(result.record.stop).toEqual({ kind: "done" });
  expect(
    (result.record.attempts ?? []).map((attempt) => attempt.model.id),
  ).toEqual(["ma", "mc"]);
  expect(t.a.calls.map((call) => call.model.id)).toEqual(["ma", "mc"]);
  expect(t.a.calls.filter((call) => call.model.id === "mb")).toHaveLength(0);
}

async function stopDuringFallbackWaitSettlesProbes(): Promise<void> {
  const t = await tierRuntime({
    harness: "a",
    model: "ma",
    fallbacks: [{ model: "mb", subscription: "pool-b" }],
  });
  scriptFallbackOutcomes(t);
  t.runtime.exhaustedPools.set("pool-b", { resetAt: Date.now() - 1_000 });
  let releaseWait!: () => void;
  const wait = new Promise<void>((resolve) => {
    releaseWait = resolve;
  });
  let enteredWait!: () => void;
  const waiting = new Promise<void>((resolve) => {
    enteredWait = resolve;
  });
  const slots: TierSlotUse = {
    tryUseTier: async (tier) => tier.subscription !== "pool-b",
    useTier: async (tier) => {
      if (tier.subscription !== "pool-b") return;
      enteredWait();
      await wait;
    },
    currentLease: () => undefined,
  };
  const turn = slotTurn(t, slots);
  await waiting;
  fs.writeFileSync(
    path.join(t.runtime.paths.goalDir, "STOP"),
    "stop\n",
    "utf8",
  );
  releaseWait();
  const result = await turn;
  expect(result.record.stop).toEqual(refusal().stop);
  expect(t.a.calls.filter((call) => call.model.id === "mb")).toHaveLength(0);
  expect(t.runtime.exhaustedPools.get("pool-b")?.probing).toBeUndefined();
}

async function dispatchDoesNotPinUnreservedFallback(): Promise<void> {
  const { repo, goal } = setupFlowRepo({
    semaphores: [
      { name: "overall", max: 2 },
      { name: "pool-a", max: 1 },
      { name: "pool-b", max: 1 },
    ],
    limits: { overallSemaphore: "overall" },
    process: oneStepFlow([]),
    aliases: {
      ...BASE_ALIASES,
      researcher: {
        harness: "a",
        model: "ma",
        subscription: "pool-a",
        fallbacks: [{ harness: "b", model: "mb", subscription: "pool-b" }],
      },
    },
    gates: [],
  });
  try {
    const a = new FakeHarness({ id: "a" });
    const b = new FakeHarness({ id: "b" });
    const handler = (
      req: Parameters<FakeHarness["turn"]>[0],
      ctx: Parameters<Parameters<FakeHarness["script"]>[0]>[1],
    ) => {
      ctx.writeOutcome(outcome({ summary: "served" }));
      return fakeTurnResult(req);
    };
    a.script(handler, { when: whenTurn({ step: "implement" }) });
    b.script(handler, { when: whenTurn({ step: "implement" }) });
    const runtime = await makeRuntime(repo, goal, { a, b });
    const dbPath = path.join(repo.dir, "leases.sqlite");
    await withLeaseDb(dbPath, async () => {
      const heldA = await acquireLease(
        {
          semaphores: [{ name: "pool-a", max: 1, declaredIn: "run.yaml" }],
          priority: 0,
          waitLimitMs: 5000,
        },
        { dbPath },
      );
      try {
        const target = resolveTurn(runtime, "implementer", "researcher");
        const available = await availableAgentTier(runtime, target, []);
        expect(available?.model.id).toBe("mb");
        expect(leaseHeldCount(dbPath, "pool-b")).toBe(0);
        expect(leaseHeldCount(dbPath, "overall")).toBe(0);
        await heldA.release();
        await writeTask(runtime, task("beta", { type: "fact-finder" }));
        await runDispatch(runtime, { iteration: 1 });
        expect(a.calls).toHaveLength(1);
        expect(b.calls).toHaveLength(0);
      } finally {
        await heldA.release();
      }
    });
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function waitsWhileEveryTierIsCapped(): Promise<void> {
  const { repo, goal } = setupFlowRepo({
    semaphores: [
      { name: "overall", max: 2 },
      { name: "pool-a", max: 1 },
      { name: "pool-b", max: 1 },
    ],
    limits: { overallSemaphore: "overall" },
    process: oneStepFlow([]),
    aliases: {
      ...BASE_ALIASES,
      researcher: {
        harness: "a",
        model: "ma",
        subscription: "pool-a",
        fallbacks: [{ harness: "b", model: "mb", subscription: "pool-b" }],
      },
    },
    gates: [],
  });
  try {
    const a = new FakeHarness({ id: "a" });
    const b = new FakeHarness({ id: "b" });
    a.script(
      (req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "served by a" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "implement" }), fallback: true },
    );
    b.script(
      (req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "served by b" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "implement" }), fallback: true },
    );
    const runtime = await makeRuntime(repo, goal, { a, b });
    const dbPath = path.join(repo.dir, "leases.sqlite");
    await withLeaseDb(dbPath, async () => {
      const heldA = await acquireLease(
        {
          semaphores: [{ name: "pool-a", max: 1, declaredIn: "run.yaml" }],
          priority: 0,
          waitLimitMs: 5000,
        },
        { dbPath },
      );
      const heldB = await acquireLease(
        {
          semaphores: [{ name: "pool-b", max: 1, declaredIn: "run.yaml" }],
          priority: 0,
          waitLimitMs: 5000,
        },
        { dbPath },
      );
      try {
        await writeTask(runtime, task("beta", { type: "fact-finder" }));
        const dispatch = runDispatch(runtime, { iteration: 1 });
        // Release the fallback after dispatch has polled past the capped tiers.
        await new Promise((resolve) => setTimeout(resolve, 250));
        await heldB.release();
        const result = await dispatch;
        expect(result.reason).toBe("boundary");
        expect(b.calls).toHaveLength(1);
        expect(a.calls).toHaveLength(0);
      } finally {
        await heldA.release();
        await heldB.release();
      }
    });
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("fallback slot selection edge cases", () => {
  it(
    "keeps a snapshotted turn bound when a reload renames the overall semaphore",
    reloadKeepsSnapshotBounds,
  );
  it(
    "switches overlapping step and tier semaphores without circular wait",
    overlappingNamesDoNotDeadlock,
  );
  it(
    "skips a fallback whose pool latches while its slot is awaited",
    skipsPoolLatchedWhileWaiting,
  );
  it(
    "tries a later live fallback before queueing on a capped one",
    triesLaterFallbackBeforeWaiting,
  );
  it(
    "honors STOP and settles probes while a fallback slot is awaited",
    stopDuringFallbackWaitSettlesProbes,
  );
  it(
    "does not pin a dispatch candidate to an unreserved fallback tier",
    dispatchDoesNotPinUnreservedFallback,
  );
  it(
    "polls until every capped tier frees and runs the wait while capped",
    waitsWhileEveryTierIsCapped,
  );
});
