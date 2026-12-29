import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { noBound } from "../helpers/consult-bound.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import {
  approver,
  tasks as flowTasks,
  writePlan,
} from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { steerWatchObserver } from "./steer-watch-helpers.js";

const TICK_MS = 20;

/** The batch's one PM turn: every steer reached it and is routed. */
function steerTurnPm(
  ids: string[],
  texts: string[],
  ran?: () => void,
): FakeTurnHandler {
  return (req, ctx) => {
    for (const text of texts) expect(promptWithFolder(req)).toContain(text);
    ctx.writeOutcome(
      outcome({
        summary: `routed ${ids.join(", ")}`,
        steerRoutes: ids.map((steer) => ({ steer, route: "architect" })),
      }),
    );
    ran?.();
    return fakeTurnResult(req);
  };
}

describe("steers dropped inside one debounce", () => {
  it("claims three queued steers as one PM turn after the debounce window", async () => {
    // The threes-drop scenario runs on the injected clock: the 15s window
    // passes in virtual time, so the batching runs without the real wait.
    // The live-drop case stays real-clock in the next test.
    const DEBOUNCE_MS = 15000;
    const { repo, goal } = setupFlowRepo({
      limits: {
        steerDebounceSeconds: DEBOUNCE_MS / 1000,
      },
    });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    // The 15s window passes in virtual time: the clock advances only through
    // the injected sleep, so the debounce logic runs without the real wait.
    let fakeNow = Date.now();
    const fakeSleep = async (ms: number): Promise<void> => {
      fakeNow += ms;
    };
    writePlan(runtime);
    const slugs = ["alpha", "beta", "gamma"];
    for (const slug of slugs) {
      await writeTask(runtime, task(slug, { scope: [`${slug}.txt`] }));
    }
    const steers = slugs.map((slug) => `Keep ${slug} unmerged.`);
    // Queue the batch up front: the debounce must claim all three together.
    for (const slug of slugs) {
      await postSteer(runtime.store, `s-${slug}`, `Keep ${slug} unmerged.`);
    }

    try {
      harness.script(
        async (req, ctx) => {
          const slug = path.basename(req.cwd!);
          fs.writeFileSync(
            path.join(req.cwd!, `${slug}.txt`),
            `${slug}\n`,
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: `${slug} implemented`,
              changeSummary: `add ${slug}.txt`,
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }), fallback: true },
      );
      harness.script(approver("approved"), {
        when: whenTurn({ step: "review" }),
        fallback: true,
      });
      harness.script(
        steerTurnPm(
          slugs.map((slug) => `s-${slug}`),
          steers,
        ),
        { when: whenTurn({ step: "pm" }) },
      );
      harness.script(
        async (req, ctx) => {
          const { tasks } = await flowTasks(runtime);
          const parkedEntries = Object.entries(tasks).filter(
            ([, flow]) => flow.status === "parked",
          );
          for (const [, flow] of parkedEntries) {
            expect(flow.cause?.kind).toBe("containment");
          }
          const parkedSlugs = parkedEntries.map(([slug]) => slug);
          ctx.writeOutcome(
            outcome({
              summary: `leave parked tasks for the architect: ${parkedSlugs.join(", ")}`,
              stallRoutes: parkedSlugs.map((slug) => ({
                slug,
                action: "leave",
                reason: "containment park left for the architect",
              })),
            }),
          );
          return fakeTurnResult(req);
        },
        {
          when: (call) => {
            if (!whenTurn({ step: "pm" })(call)) return false;
            const stalledParks = promptWithFolder(call)
              .match(/^-\s*stalled parks:\s*(.*)$/m)?.[1]
              ?.trim()
              .replace(/^`|`$/g, "");
            return stalledParks !== undefined && stalledParks !== "none";
          },
        },
      );

      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        seenSteers: [],
        steerWatchTickMs: TICK_MS,
        now: () => fakeNow,
        sleep: fakeSleep,
      });

      expect(dispatched.reason).toBe("boundary");
      const batchPm = harness.calls.filter(
        (call) =>
          fakeTurnIdentity(call).step === "pm" &&
          steers.every((text) => promptWithFolder(call).includes(text)),
      );
      expect(batchPm).toHaveLength(1);
      for (const text of steers)
        expect(promptWithFolder(batchPm[0]!)).toContain(text);
      const merged = (await flowTasks(runtime)).tasks;
      for (const slug of slugs) {
        expect(merged[slug]!.status).toBe("merged");
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("holds a pass with nothing in flight until the batch's window closes", async () => {
    const DEBOUNCE_MS = 1000;
    const { repo, goal } = setupFlowRepo({
      limits: {
        steerDebounceSeconds: DEBOUNCE_MS / 1000,
      },
    });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    writePlan(runtime);
    const ids = ["alpha", "beta", "gamma"].map((slug) => `s-${slug}`);
    const steers = ["alpha", "beta", "gamma"].map(
      (slug) => `Keep ${slug} unmerged.`,
    );

    try {
      harness.script(steerTurnPm(ids, steers), {
        when: whenTurn({ step: "pm" }),
      });

      let fakeNow = Date.now();
      let releaseSleep!: () => void;
      let allowAdvance = false;
      const sleepEntered = new Promise<void>((resolve) => {
        releaseSleep = resolve;
      });
      let resumeSleep!: () => void;
      const advanceGate = new Promise<void>((resolve) => {
        resumeSleep = resolve;
      });
      const fakeSleep = async (
        ms: number,
        opts?: { signal?: AbortSignal },
      ): Promise<void> => {
        releaseSleep();
        if (!allowAdvance) {
          if (opts?.signal?.aborted) return;
          await new Promise<void>((resolve) => {
            const onAbort = () => resolve();
            opts?.signal?.addEventListener("abort", onAbort, { once: true });
            void advanceGate.then(() => {
              opts?.signal?.removeEventListener("abort", onAbort);
              resolve();
            });
          });
          if (opts?.signal?.aborted) return;
        }
        fakeNow += ms;
      };
      const watch = steerWatchObserver();

      await postSteer(runtime.store, ids[0]!, steers[0]!);

      const dispatched = runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        seenSteers: [],
        steerWatchTickMs: TICK_MS,
        now: () => fakeNow,
        sleep: fakeSleep,
        onSteerWatchTick: watch.onTick,
      });

      await sleepEntered;
      fakeNow += 200;
      await postSteer(runtime.store, ids[1]!, steers[1]!);
      const afterSecond = performance.now();
      await watch.waitForTick(
        (t) => t.startedAt > afterSecond,
        "second steer sighted inside debounce window",
      );
      fakeNow += 200;
      await postSteer(runtime.store, ids[2]!, steers[2]!);
      const afterThird = performance.now();
      await watch.waitForTick(
        (t) => t.startedAt > afterThird,
        "third steer sighted inside debounce window",
      );
      expect(
        harness.calls.filter((call) => fakeTurnIdentity(call).step === "pm"),
      ).toHaveLength(0);
      allowAdvance = true;
      resumeSleep();

      expect((await dispatched).reason).toBe("boundary");
      const pm = harness.calls.filter(
        (call) => fakeTurnIdentity(call).step === "pm",
      );
      expect(pm).toHaveLength(1);
      for (const text of steers)
        expect(promptWithFolder(pm[0]!)).toContain(text);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("background steer PM turns", () => {
  it("keeps admitting ready tasks up to all-turns while the steer route turn is pending", async () => {
    const { repo, goal } = setupFlowRepo({
      semaphores: [{ name: "all-turns", max: 5 }],
      limits: { overallSemaphore: "all-turns" },
    });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    writePlan(runtime);
    const slugs = ["t1", "t2", "t3", "t4", "t5"];
    for (const slug of slugs)
      await writeTask(runtime, task(slug, { scope: [`${slug}.txt`] }));
    await postSteer(runtime.store, "s-hold", "Route this while work runs.");
    let releasePm!: () => void;
    const pmGate = new Promise<void>((resolve) => {
      releasePm = resolve;
    });
    let releaseTasks!: () => void;
    const taskGate = new Promise<void>((resolve) => {
      releaseTasks = resolve;
    });
    let pmCalls = 0;
    const active = new Set<string>();
    harness.script(
      async (req, ctx) => {
        pmCalls += 1;
        await pmGate;
        ctx.writeOutcome(
          outcome({
            summary: "routed the steer",
            steerRoutes: [{ steer: "s-hold", route: "architect" }],
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "pm" }) },
    );
    harness.script(
      async (req, ctx) => {
        const slug = path.basename(req.cwd!);
        active.add(slug);
        await taskGate;
        fs.writeFileSync(
          path.join(req.cwd!, `${slug}.txt`),
          `${slug}\n`,
          "utf8",
        );
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: `${slug} implemented`,
            changeSummary: `add ${slug}.txt`,
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "implement" }), fallback: true },
    );
    harness.script(approver("approved"), {
      when: whenTurn({ step: "review" }),
      fallback: true,
    });
    try {
      const dispatched = runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        seenSteers: [],
        steerWatchTickMs: TICK_MS,
      });
      const deadline = Date.now() + 45_000;
      while (
        Date.now() < deadline &&
        !(active.size === slugs.length && pmCalls === 1)
      ) {
        await sleep(10);
      }
      expect([...active].sort()).toEqual(slugs);
      expect(pmCalls).toBe(1);
      releasePm();
      releaseTasks();
      expect((await dispatched).reason).toBe("boundary");
      expect(pmCalls).toBe(1);
    } finally {
      releasePm();
      releaseTasks();
      cleanupFlowRepo(repo);
    }
  });
});
