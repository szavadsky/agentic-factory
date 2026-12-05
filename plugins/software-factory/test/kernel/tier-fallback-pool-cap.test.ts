import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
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
import { outcome } from "./test-env.js";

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
      outcome({ summary: "implemented", changeSummary: "add task file" }),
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

    const result = await runDispatch(runtime, { ...noBound, iteration: 1 });

    expect(result.reason).toBe("boundary");
    expect(implementModelIds([...a.calls, ...b.calls])).toEqual(["ma", "mb"]);
    const state = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    expect(state.tasks.alpha!.status).toBe("merged");
    expect(state.tasks.beta!.status).toBe("merged");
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
      outcome({ summary: "implemented", changeSummary: `add ${slug}.txt` }),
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

    const dispatch = runDispatch(runtime, { ...noBound, iteration: 1 });
    await held.bothHeld();
    // Give the dispatch loop time to try gamma while both pools are full.
    await new Promise((resolve) => setTimeout(resolve, 500));
    held.release();
    const result = await dispatch;

    expect(result.reason).toBe("boundary");
    expect(held.ranWhileBothHeld()).toBe(false);
    expect(held.gammaRanAfterRelease()).toBe(true);
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("pool-cap fallback tiers", () => {
  it(
    "starts a task on an idle fallback pool when the primary pool is at its concurrency cap",
    runOnIdlePoolFallback,
    60_000,
  );

  it(
    "waits while every pool in the chain is at its concurrency cap",
    waitsWhileEveryPoolIsCapped,
    60_000,
  );
});
