import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  acquireLease,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { queuedRequest, withLeaseDb } from "../helpers/lease-process.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  twoPartyBarrier,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { approver } from "./saga-helpers.js";
import { oneStepFlow } from "./semaphores-helpers.js";
import { outcome, integrated } from "./test-env.js";

const BASE_ALIASES = {
  architect: { harness: "a", model: "ma-arch" },
  pm: { harness: "a", model: "ma-pm" },
  reviewer: { harness: "b", model: "mb-review" },
  steward: { harness: "a", model: "ma-steward" },
};

const POOL_FALLBACK_IMPLEMENTER = {
  harness: "a",
  model: "ma",
  subscription: "pool-a",
  fallbacks: [{ harness: "b", model: "mb", subscription: "pool-b" }],
};

function scriptFallbackTiers(
  harness: FakeHarness,
  implement: FakeTurnHandler,
): void {
  harness.script(implement, {
    when: whenTurn({ step: "implement" }),
    fallback: true,
  });
  harness.script(approver("approved"), {
    when: whenTurn({ step: "review" }),
    fallback: true,
  });
}

function implementAfterBarrier(barrier: () => Promise<void>): FakeTurnHandler {
  return async (req, ctx) => {
    await barrier();
    fs.writeFileSync(
      path.join(req.cwd!, `${path.basename(req.cwd!)}.txt`),
      "done\n",
      "utf8",
    );
    ctx.writeOutcome(
      integrated({ summary: "implemented", changeSummary: "add task file" }),
    );
    return fakeTurnResult(req);
  };
}

function implementModelIds(
  calls: Parameters<FakeHarness["turn"]>[0][],
): string[] {
  return calls
    .filter((call) => fakeTurnIdentity(call).step === "implement")
    .map((call) => call.model.id)
    .sort();
}

function poolCappedRepo() {
  return setupFlowRepo({
    semaphores: [
      { name: "overall", max: 2 },
      { name: "pool-a", max: 1 },
      { name: "pool-b", max: 1 },
    ],
    limits: { overallSemaphore: "overall" },
    aliases: { ...BASE_ALIASES, implementer: POOL_FALLBACK_IMPLEMENTER },
  });
}

function hold(dbPath: string, name: string): ReturnType<typeof acquireLease> {
  return acquireLease(
    {
      semaphores: [{ name, max: 1, declaredIn: "run.yaml" }],
      priority: 0,
      waitLimitMs: 5000,
    },
    { dbPath },
  );
}

function heldNames(dbPath: string): string[] {
  return readLeaseStoreStatus({ dbPath }).holds.flatMap((entry) =>
    entry.semaphores.map((sem) => sem.name),
  );
}

async function twoTasksOnBothPools(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
): Promise<{ runtime: KernelRuntime; a: FakeHarness; b: FakeHarness }> {
  const a = new FakeHarness({ id: "a" });
  const b = new FakeHarness({ id: "b" });
  // Both implement turns wait for the peer: a task that waits on the primary's
  // full pool never arrives and the barrier times out.
  const implement = implementAfterBarrier(twoPartyBarrier(2_000));
  scriptFallbackTiers(a, implement);
  scriptFallbackTiers(b, implement);
  const runtime = await makeRuntime(repo, goal, { a, b });
  await writeTask(runtime, task("alpha", { scope: ["alpha-area"] }));
  await writeTask(runtime, task("beta", { scope: ["beta-area"] }));
  return { runtime, a, b };
}

async function runOnIdlePoolFallback(): Promise<void> {
  const { repo, goal } = poolCappedRepo();
  try {
    const { runtime, a, b } = await twoTasksOnBothPools(repo, goal);
    const dbPath = path.join(repo.dir, "leases.sqlite");
    await withLeaseDb(dbPath, async () => {
      const result = await runDispatch(runtime, { iteration: 1 });
      expect(result.reason).toBe("boundary");
      expect(implementModelIds([...a.calls, ...b.calls])).toEqual(["ma", "mb"]);
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      expect(state.tasks.alpha!.status).toBe("merged");
      expect(state.tasks.beta!.status).toBe("merged");
      expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
    });
  } finally {
    cleanupFlowRepo(repo);
  }
}

interface HeldPools {
  implement: FakeTurnHandler;
  bothHeld: () => Promise<void>;
  release: () => void;
  ranWhileBothHeld: () => boolean;
  gammaRanAfterRelease: () => boolean;
}

/** Alpha and beta hold the two capped pools until the test releases them. */
function heldPools(): HeldPools {
  let holding = 0;
  let ranWhileBothHeld = false;
  let released = false;
  let gammaRanAfterRelease = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const implement: FakeTurnHandler = async (req, ctx) => {
    const slug = path.basename(req.cwd!);
    if (slug === "gamma") {
      // Both capped tiers are still occupied: no admission may start it.
      if (holding >= 2) ranWhileBothHeld = true;
      if (released) gammaRanAfterRelease = true;
    } else {
      holding += 1;
      await gate;
      holding -= 1;
    }
    fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), "done\n", "utf8");
    ctx.writeOutcome(
      integrated({
        summary: "implemented",
        changeSummary: `add ${slug}.txt`,
      }),
    );
    return fakeTurnResult(req);
  };
  return {
    implement,
    bothHeld: async () => {
      const deadline = Date.now() + 10_000;
      while (holding < 2) {
        if (Date.now() > deadline) {
          throw new Error("alpha and beta never occupied both capped pools");
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    release: () => {
      released = true;
      release();
    },
    ranWhileBothHeld: () => ranWhileBothHeld,
    gammaRanAfterRelease: () => gammaRanAfterRelease,
  };
}

async function waitsWhileEveryPoolIsCapped(): Promise<void> {
  const { repo, goal } = setupFlowRepo({
    semaphores: [
      { name: "overall", max: 3 },
      { name: "pool-a", max: 1 },
      { name: "pool-b", max: 1 },
    ],
    limits: { overallSemaphore: "overall" },
    aliases: { ...BASE_ALIASES, implementer: POOL_FALLBACK_IMPLEMENTER },
  });
  try {
    const a = new FakeHarness({ id: "a" });
    const b = new FakeHarness({ id: "b" });
    const held = heldPools();
    scriptFallbackTiers(a, held.implement);
    scriptFallbackTiers(b, held.implement);
    const runtime = await makeRuntime(repo, goal, { a, b });
    for (const slug of ["alpha", "beta", "gamma"]) {
      await writeTask(runtime, task(slug, { scope: [`${slug}-area`] }));
    }
    const dbPath = path.join(repo.dir, "leases.sqlite");
    await withLeaseDb(dbPath, async () => {
      try {
        const dispatch = runDispatch(runtime, { iteration: 1 });
        await held.bothHeld();
        await new Promise((resolve) => setTimeout(resolve, 200));
        held.release();
        const result = await dispatch;
        expect(result.reason).toBe("boundary");
        expect(held.ranWhileBothHeld()).toBe(false);
        expect(held.gammaRanAfterRelease()).toBe(true);
        expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
      } finally {
        held.release();
      }
    });
  } finally {
    cleanupFlowRepo(repo);
  }
}

const CHAIN_ALIASES = {
  architect: { harness: "a", model: "ma-arch" },
  pm: { harness: "a", model: "ma-pm" },
  reviewer: { harness: "b", model: "mb-review" },
  steward: { harness: "a", model: "ma-steward" },
};

function subscriptionChainRepo(
  fallbacks: { harness: string; model: string; subscription: string }[],
  semaphores: { name: string; max: number }[],
  harnesses: string[],
) {
  return setupFlowRepo({
    semaphores: [
      { name: "overall", max: 2 },
      { name: "step", max: 1 },
      ...semaphores,
    ],
    limits: { overallSemaphore: "overall" },
    process: oneStepFlow(["step"]),
    aliases: {
      ...CHAIN_ALIASES,
      researcher: {
        harness: "a",
        model: "ma",
        subscription: "pool-a",
        fallbacks,
      },
    },
    harnessSemaphores: Object.fromEntries(
      harnesses.map((id) => [id, `harness-${id}`]),
    ),
    gates: [],
  });
}

const CHAIN_HARNESS_SEMAPHORES = [
  { name: "harness-a", max: 1 },
  { name: "harness-b", max: 1 },
  { name: "harness-c", max: 1 },
];

const CHAIN_POOL_SEMAPHORES = [
  { name: "pool-a", max: 1 },
  { name: "pool-b", max: 1 },
  { name: "pool-c", max: 1 },
];

async function fallbackTierAcquiresItsOwnSubscriptionSlot(): Promise<void> {
  const { repo, goal } = subscriptionChainRepo(
    [{ harness: "b", model: "mb", subscription: "pool-b" }],
    [
      ...CHAIN_POOL_SEMAPHORES.slice(0, 2),
      ...CHAIN_HARNESS_SEMAPHORES.slice(0, 2),
    ],
    ["a", "b"],
  );
  try {
    const a = new FakeHarness({ id: "a" });
    const b = new FakeHarness({ id: "b" });
    let primaryCalled!: () => void;
    const primary = new Promise<void>((resolve) => {
      primaryCalled = resolve;
    });
    a.script(
      (req) => {
        primaryCalled();
        return fakeTurnResult(req, {
          stop: { kind: "infra", cause: "timeout" },
        });
      },
      { when: whenTurn({ step: "implement" }) },
    );
    b.script(
      (req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "served by fallback" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "implement" }) },
    );
    const runtime = await makeRuntime(repo, goal, { a, b });
    const dbPath = path.join(repo.dir, "leases.sqlite");
    await withLeaseDb(dbPath, async () => {
      const heldFallback = await hold(dbPath, "pool-b");
      try {
        await writeTask(runtime, task("probe", { type: "fact-finder" }));
        const dispatch = runDispatch(runtime, { iteration: 1 });
        await primary;
        await queuedRequest(dbPath, "pool-b");
        expect(b.calls).toHaveLength(0);
        const duringWait = heldNames(dbPath);
        expect(duringWait).toEqual(["pool-b"]);
        await heldFallback.release();
        const result = await dispatch;
        expect(result.reason).toBe("boundary");
        expect(a.calls).toHaveLength(1);
        expect(b.calls).toHaveLength(1);
        expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
      } finally {
        await heldFallback.release();
      }
    });
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function admittedFallbackTierAcquiresNextTierSlot(): Promise<void> {
  const { repo, goal } = subscriptionChainRepo(
    [
      { harness: "b", model: "mb", subscription: "pool-b" },
      { harness: "c", model: "mc", subscription: "pool-c" },
    ],
    [...CHAIN_POOL_SEMAPHORES, ...CHAIN_HARNESS_SEMAPHORES],
    ["a", "b", "c"],
  );
  try {
    const a = new FakeHarness({ id: "a" });
    const b = new FakeHarness({ id: "b" });
    const c = new FakeHarness({ id: "c" });
    let fallbackCalled!: () => void;
    const fallback = new Promise<void>((resolve) => {
      fallbackCalled = resolve;
    });
    a.script(
      (req) =>
        fakeTurnResult(req, { stop: { kind: "infra", cause: "timeout" } }),
      { when: whenTurn({ step: "implement" }) },
    );
    b.script(
      (req) => {
        fallbackCalled();
        return fakeTurnResult(req, {
          stop: { kind: "infra", cause: "timeout" },
        });
      },
      { when: whenTurn({ step: "implement" }) },
    );
    c.script(
      (req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "served by next tier" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "implement" }) },
    );
    const runtime = await makeRuntime(repo, goal, { a, b, c });
    const dbPath = path.join(repo.dir, "leases.sqlite");
    await withLeaseDb(dbPath, async () => {
      const heldPrimary = await hold(dbPath, "pool-a");
      const heldNext = await hold(dbPath, "pool-c");
      try {
        await writeTask(runtime, task("probe", { type: "fact-finder" }));
        const dispatch = runDispatch(runtime, { iteration: 1 });
        await fallback;
        await queuedRequest(dbPath, "pool-c");
        expect(a.calls).toHaveLength(0);
        expect(c.calls).toHaveLength(0);
        const duringWait = heldNames(dbPath).sort();
        expect(duringWait).toEqual(["pool-a", "pool-c"]);
        await heldPrimary.release();
        await heldNext.release();
        const result = await dispatch;
        expect(result.reason).toBe("boundary");
        expect(b.calls).toHaveLength(1);
        expect(c.calls).toHaveLength(1);
        expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
      } finally {
        await heldPrimary.release();
        await heldNext.release();
      }
    });
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("pool-cap fallback tiers", () => {
  it(
    "starts a task on an idle fallback pool when the primary pool is at its concurrency cap",
    runOnIdlePoolFallback,
  );

  it(
    "waits while every pool in the chain is at its concurrency cap",
    waitsWhileEveryPoolIsCapped,
  );
});

describe("fallback subscription semaphores", () => {
  it(
    "releases the primary tier slot and acquires the fallback tier's slot, waiting while it is capped",
    fallbackTierAcquiresItsOwnSubscriptionSlot,
  );

  it(
    "releases an admitted fallback tier's slot and acquires the next tier's slot, waiting while it is capped",
    admittedFallbackTierAcquiresNextTierSlot,
  );
});
