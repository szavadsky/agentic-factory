import { describe, expect, it } from "bun:test";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { createSteerWatch } from "../../src/kernel/dispatch-watch.js";
import { postSteer, type Steer } from "../../src/kernel/mailbox.js";
import type { ArtifactStore, KernelRuntime } from "../../src/kernel/types.js";
import { waitForCondition } from "../helpers/process.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { inboxHas, writePlan } from "./steer-helpers.js";
import { steerWatchObserver } from "./steer-watch-helpers.js";

const WATCH_TICK_MS = 20;
const DEBOUNCE_SECONDS = 0.03;

async function watchWoke(
  store: ArtifactStore,
  expectWake: boolean,
  opts: { deliver?: (steer: Steer) => Promise<boolean> } = {},
): Promise<{ woke: boolean; announcedIds: string[] }> {
  const observer = steerWatchObserver();
  let fakeNow = 1_000;
  const watch = createSteerWatch(store, new Set(), {
    tickMs: WATCH_TICK_MS,
    debounceMs: DEBOUNCE_SECONDS * 1000,
    now: () => fakeNow,
    onTick: observer.onTick,
    ...opts,
  });
  let woke = false;
  try {
    void watch.wake().then(() => {
      woke = true;
    });
    if (expectWake) {
      await waitForCondition(
        () => woke && observer.ticks.some((t) => t.announced),
        "steer watch wake",
        2_000,
      );
    } else {
      const firstTick = await observer.waitForTick(
        (t) => t.scanned > 0,
        "initial steer watch tick",
      );
      fakeNow = firstTick.now + DEBOUNCE_SECONDS * 1000 + 1;
      const targetNow = fakeNow;
      await observer.waitForTick(
        (t) => t.now >= targetNow,
        "steer watch tick past debounce",
      );
    }
    return {
      woke,
      announcedIds: observer.ticks.flatMap((t) => t.announcedIds),
    };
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
      const result = await watchWoke(runtime.store, true);
      expect(result.woke).toBe(true);
      expect(result.announcedIds).toEqual(["s-both"]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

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
      const result = await watchWoke(runtime.store, false, {
        deliver: async (steer) => {
          delivered.push(steer.id);
          return false;
        },
      });
      expect(result.woke).toBe(false);
      expect(result.announcedIds).toEqual([]);
      expect(delivered).toEqual([]);
      expect(inboxHas(runtime, "s-wait")).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
