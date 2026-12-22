import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import type { TierSlotUse } from "../../src/kernel/flow-types.js";
import { semaphoresFor } from "../../src/kernel/semaphores.js";
import { acquireAgentSlot } from "../../src/kernel/turn-slots.js";
import { noBound } from "../helpers/consult-bound.js";
import { waitForCondition } from "../helpers/process.js";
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
        ctx.writeOutcome(outcome({ summary: `done on ${model}` }));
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
  try {
    const target = resolveTurn(t.runtime, "implementer", "implementer");
    const lease = await acquireAgentSlot(t.runtime, target, []);
    expect(lease).toBeDefined();
    if (lease === undefined) throw new Error("no lease");
    const semaphores = semaphoresFor(t.runtime.configs);
    expect(semaphores.held("overall")).toBe(1);
    expect(semaphores.held("pool-x")).toBe(1);
    if (t.runtime.configs.run?.limits !== undefined)
      t.runtime.configs.run.limits.overallSemaphore = "pool-x";
    await lease.useTier(lease.target.tiers[0]!);
    expect(semaphores.held("overall")).toBe(1);
    expect(semaphores.held("pool-x")).toBe(1);
    lease.release();
    expect(semaphores.held("overall")).toBe(0);
    expect(semaphores.held("pool-x")).toBe(0);
  } finally {
    cleanupFlowRepo(t.repo);
  }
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
  const semaphores = semaphoresFor(runtime.configs);
  let leaseX: Awaited<ReturnType<typeof acquireAgentSlot>>;
  let leaseY: Awaited<ReturnType<typeof acquireAgentSlot>>;
  try {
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
    expect(semaphores.held("X")).toBe(1);
    expect(semaphores.held("Y")).toBe(1);
    if (winner === "x") {
      leaseX.release();
      await pY;
      leaseY.release();
    } else {
      leaseY.release();
      await pX;
      leaseX.release();
    }
    expect(semaphores.held("X")).toBe(0);
    expect(semaphores.held("Y")).toBe(0);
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
  try {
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
      tryUseTier: (tier) => tier.subscription !== "pool-b",
      useTier: async (tier) => {
        if (tier.subscription !== "pool-b") return;
        enteredWait();
        await wait;
      },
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
  } finally {
    cleanupFlowRepo(t.repo);
  }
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
  try {
    scriptFallbackOutcomes(t);
    const slots: TierSlotUse = {
      tryUseTier: (tier) => tier.model.id === "ma" || tier.model.id === "mc",
      useTier: async () => {
        throw new Error(
          "queued on a capped fallback while a later leg was free",
        );
      },
    };
    const result = await slotTurn(t, slots);
    expect(result.record.model).toEqual({ id: "mc" });
    expect(result.record.stop).toEqual({ kind: "done" });
    expect(t.a.calls.filter((call) => call.model.id === "mb")).toHaveLength(0);
    expect(t.a.calls.filter((call) => call.model.id === "mc")).toHaveLength(1);
  } finally {
    cleanupFlowRepo(t.repo);
  }
}

async function stopDuringFallbackWaitSettlesProbes(): Promise<void> {
  const t = await tierRuntime({
    harness: "a",
    model: "ma",
    fallbacks: [{ model: "mb", subscription: "pool-b" }],
  });
  try {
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
      tryUseTier: (tier) => tier.subscription !== "pool-b",
      useTier: async (tier) => {
        if (tier.subscription !== "pool-b") return;
        enteredWait();
        await wait;
      },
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
  } finally {
    cleanupFlowRepo(t.repo);
  }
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
  let releaseB: (() => void) | undefined;
  let restore: (() => void) | undefined;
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
    const semaphores = semaphoresFor(runtime.configs);
    const originalTryAcquireHold = semaphores.tryAcquireHold;
    restore = () => {
      semaphores.tryAcquireHold = originalTryAcquireHold;
    };
    let probedFallback!: () => void;
    const fallbackProbed = new Promise<void>((resolve) => {
      probedFallback = resolve;
    });
    let signaled = false;
    semaphores.tryAcquireHold = (names) => {
      const hold = originalTryAcquireHold.call(semaphores, names);
      if (!signaled && hold !== undefined && names.includes("pool-b")) {
        signaled = true;
        probedFallback();
      }
      return hold;
    };
    const heldA = semaphores.tryAcquire(["pool-a"]);
    expect(heldA).toBeDefined();
    if (heldA === undefined) throw new Error("pool-a busy");
    await writeTask(runtime, task("beta", { type: "fact-finder" }));
    const dispatch = runDispatch(runtime, { ...noBound, iteration: 1 });
    await fallbackProbed;
    heldA();
    const heldB = semaphores.tryAcquire(["pool-b"]);
    expect(heldB).toBeDefined();
    if (heldB === undefined) throw new Error("pool-b busy");
    let releasedB = false;
    releaseB = () => {
      if (releasedB) return;
      releasedB = true;
      heldB();
    };
    const ranOnA = await waitForCondition(
      () => a.calls.length > 0,
      "task on freed primary tier",
      10_000,
    ).then(
      () => true,
      () => false,
    );
    releaseB();
    const result = await dispatch;
    expect(result.reason).toBe("boundary");
    expect(ranOnA).toBe(true);
    expect(b.calls).toHaveLength(0);
  } finally {
    restore?.();
    releaseB?.();
    cleanupFlowRepo(repo);
  }
}

async function triesLaterSemaphoreFallbackBeforeWaiting(): Promise<void> {
  const { repo, goal } = setupFlowRepo({
    semaphores: [
      { name: "overall", max: 2 },
      { name: "pool-a", max: 1 },
      { name: "pool-b", max: 1 },
      { name: "pool-c", max: 1 },
    ],
    limits: { overallSemaphore: "overall" },
    process: oneStepFlow([]),
    aliases: {
      ...BASE_ALIASES,
      researcher: {
        harness: "a",
        model: "ma",
        subscription: "pool-a",
        fallbacks: [
          { harness: "b", model: "mb", subscription: "pool-b" },
          { harness: "c", model: "mc", subscription: "pool-c" },
        ],
      },
    },
    gates: [],
  });
  let releaseB: (() => void) | undefined;
  try {
    const a = new FakeHarness({ id: "a" });
    const b = new FakeHarness({ id: "b" });
    const c = new FakeHarness({ id: "c" });
    a.script((req) => fakeTurnResult(req, refusal()), {
      when: whenTurn({ step: "implement" }),
    });
    const deliver = (
      req: Parameters<FakeHarness["turn"]>[0],
      ctx: Parameters<Parameters<FakeHarness["script"]>[0]>[1],
    ) => {
      ctx.writeOutcome(outcome({ summary: "served" }));
      return fakeTurnResult(req);
    };
    b.script(deliver, { when: whenTurn({ step: "implement" }) });
    c.script(deliver, { when: whenTurn({ step: "implement" }) });
    const runtime = await makeRuntime(repo, goal, { a, b, c });
    const semaphores = semaphoresFor(runtime.configs);
    const heldB = semaphores.tryAcquire(["pool-b"]);
    expect(heldB).toBeDefined();
    if (heldB === undefined) throw new Error("pool-b busy");
    releaseB = heldB;
    await writeTask(runtime, task("probe", { type: "fact-finder" }));
    const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
    expect(result.reason).toBe("boundary");
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(0);
    expect(c.calls).toHaveLength(1);
  } finally {
    releaseB?.();
    cleanupFlowRepo(repo);
  }
}

describe("fallback slot selection edge cases", () => {
  it(
    "keeps a snapshotted turn bound when a reload renames the overall semaphore",
    reloadKeepsSnapshotBounds,
    60_000,
  );
  it(
    "switches overlapping step and tier semaphores without circular wait",
    overlappingNamesDoNotDeadlock,
    60_000,
  );
  it(
    "skips a fallback whose pool latches while its slot is awaited",
    skipsPoolLatchedWhileWaiting,
    60_000,
  );
  it(
    "tries a later live fallback before queueing on a capped one",
    triesLaterFallbackBeforeWaiting,
    60_000,
  );
  it(
    "honors STOP and settles probes while a fallback slot is awaited",
    stopDuringFallbackWaitSettlesProbes,
    60_000,
  );
  it(
    "does not pin a dispatch candidate to an unreserved fallback tier",
    dispatchDoesNotPinUnreservedFallback,
    60_000,
  );
  it(
    "tries a later live semaphore fallback before waiting on a capped one",
    triesLaterSemaphoreFallbackBeforeWaiting,
    60_000,
  );
});
