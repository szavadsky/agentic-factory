import { describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { createSteerWatch } from "../../src/kernel/dispatch-watch.js";
import { postSteer, type Steer } from "../../src/kernel/mailbox.js";
import type { ArtifactStore, KernelRuntime } from "../../src/kernel/types.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { inboxHas, writePlan } from "./steer-helpers.js";

const WATCH_TICK_MS = 20;
const DEBOUNCE_SECONDS = 0.03;
const SETTLE_WAIT_MS = 300;

async function watchWoke(
  store: ArtifactStore,
  opts: { deliver?: (steer: Steer) => Promise<boolean> } = {},
): Promise<boolean> {
  const watch = createSteerWatch(store, new Set(), {
    tickMs: WATCH_TICK_MS,
    debounceMs: DEBOUNCE_SECONDS * 1000,
    ...opts,
  });
  let woke = false;
  try {
    void watch.wake().then(() => {
      woke = true;
    });
    await sleep(SETTLE_WAIT_MS);
    return woke;
  } finally {
    watch.stop();
  }
}

async function prePlanRuntime(): Promise<{
  repo: ReturnType<typeof setupFlowRepo>["repo"];
  runtime: KernelRuntime;
}> {
  const { repo, goal } = setupFlowRepo();
  const runtime = await makeRuntime(repo, goal, {
    fake: new FakeHarness({ id: "fake" }),
  });
  return { repo, runtime };
}

describe("the inbox watch's due rule", () => {
  it("wakes for an urgent steer whose words ask for the boundary, with no plan", async () => {
    const { repo, runtime } = await prePlanRuntime();
    try {
      expect(await runtime.store.plans.exists()).toBe(false);
      await postSteer(
        runtime.store,
        "s-both",
        "---\nurgent: true\n---\nWe will revisit this at the next boundary.",
      );
      expect(await watchWoke(runtime.store)).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("leaves a non-urgent boundary steer for the consult", async () => {
    const { repo, runtime } = await prePlanRuntime();
    try {
      writePlan(runtime);
      await postSteer(
        runtime.store,
        "s-wait",
        "Wait for the boundary before re-planning beta.",
      );
      const delivered: string[] = [];
      const woke = await watchWoke(runtime.store, {
        deliver: async (steer) => {
          delivered.push(steer.id);
          return false;
        },
      });
      expect(woke).toBe(false);
      expect(delivered).toEqual([]);
      expect(inboxHas(runtime, "s-wait")).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
