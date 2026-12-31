import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { TurnRequest } from "../../src/harness/types.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { isRetryableFaultCause } from "../../src/kernel/fault-policy.js";
import { createDrainController } from "../../src/kernel/signals.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  type FlowRepoOptions,
  makeRuntime,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { integrated, outcome } from "./test-env.js";

const TWO_LEG_ALIASES: FlowRepoOptions["aliases"] = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  digest: { harness: "fake", model: "fake-digest" },
  implementer: {
    harness: "fake",
    model: "fake-a",
    fallbacks: [{ model: "fake-b" }],
  },
  researcher: { harness: "fake", model: "fake-research" },
  reviewer: { harness: "fake", model: "fake-review" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

const CRASH_STOP = {
  kind: "infra",
  cause: "crash",
  details: "exit 1, signal none",
} as const;

function writeIntegratedFile(
  req: TurnRequest,
  ctx: { writeOutcome(v: unknown): void },
  file: string,
  summary: string,
) {
  fs.writeFileSync(path.join(req.cwd!, file), `${file}\n`, "utf8");
  ctx.writeOutcome(
    integrated({
      summary,
      changeSummary: `add ${file}`,
    }),
  );
  return fakeTurnResult(req);
}

function approveReview(
  harness: FakeHarness,
  when: Parameters<FakeHarness["script"]>[1],
) {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        integrated({
          summary: "approved",
          verdict: "approve",
          changeSummary: "approved change",
        }),
      );
      return fakeTurnResult(req);
    },
    { ...when, fallback: true },
  );
}

describe("isRetryableFaultCause", () => {
  it("admits outage, setup, and crash causes and rejects non-retryable causes", () => {
    for (const cause of [
      "crash",
      "crash: exit 1, signal none",
      "setup",
      "setup: install failed",
      "network",
      "rate",
      "auth",
      "quota",
      "unavailable",
      "timeout: worker RPC timeout waiting for ready (60000ms)",
    ]) {
      expect(isRetryableFaultCause(cause)).toBe(true);
    }
    for (const cause of [
      "timeout",
      "timeout: turn overran 30000ms",
      "overflow",
      "protocol",
      "glitch",
      "",
    ]) {
      expect(isRetryableFaultCause(cause)).toBe(false);
    }
  });
});

describe("crashed step re-enters dispatch promptly within the launch", () => {
  it("retries a crashed step while a sibling holds the other slot and another ready task dispatches", async () => {
    const { repo, goal } = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall", infraRetrySeconds: 0.05 },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      let crashedAttempts = 0;
      let releaseBlocker!: () => void;
      const blockerGate = new Promise<void>((resolve) => {
        releaseBlocker = resolve;
      });
      let retriedWhileBlockerRunning = false;
      let blockerDone = false;
      let siblingRan = false;
      const safety = setTimeout(() => releaseBlocker(), 30_000);
      safety.unref?.();

      harness.script(
        (req, ctx) => {
          crashedAttempts += 1;
          if (crashedAttempts === 1) {
            return fakeTurnResult(req, { stop: CRASH_STOP });
          }
          retriedWhileBlockerRunning = !blockerDone;
          releaseBlocker();
          return writeIntegratedFile(
            req,
            ctx,
            "crashed.txt",
            "retried and implemented",
          );
        },
        {
          when: whenTurn({ slug: "crashed", step: "implement" }),
          fallback: true,
        },
      );
      harness.script(
        async (req, ctx) => {
          await blockerGate;
          blockerDone = true;
          return writeIntegratedFile(req, ctx, "blocker.txt", "blocker done");
        },
        { when: whenTurn({ slug: "blocker", step: "implement" }) },
      );
      harness.script(
        (req, ctx) => {
          siblingRan = true;
          return writeIntegratedFile(req, ctx, "sibling.txt", "sibling done");
        },
        { when: whenTurn({ slug: "sibling", step: "implement" }) },
      );
      approveReview(harness, { when: whenTurn({ step: "review" }) });

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(
        runtime,
        task("crashed", {
          flow: "just-implement",
          scope: ["crashed.txt"],
          order: 1,
        }),
      );
      await writeTask(
        runtime,
        task("blocker", {
          flow: "just-implement",
          scope: ["blocker.txt"],
          order: 2,
        }),
      );
      await writeTask(
        runtime,
        task("sibling", {
          flow: "just-implement",
          scope: ["sibling.txt"],
          order: 3,
        }),
      );

      const result = await runDispatch(runtime, { iteration: 1 });
      clearTimeout(safety);

      expect(result.reason).toBe("boundary");
      expect(crashedAttempts).toBe(2);
      expect(retriedWhileBlockerRunning).toBe(true);
      expect(siblingRan).toBe(true);

      const records = await runtime.store.listRecords();
      const crashedImpls = records.filter(
        (r) =>
          r.slug === "crashed" &&
          r.step === "implement" &&
          r.actor === "agent" &&
          r.iteration === 1,
      );
      expect(crashedImpls).toHaveLength(2);
      expect(crashedImpls[0]!.stop).toEqual(CRASH_STOP);
      expect(crashedImpls[1]!.stop).toEqual({ kind: "done" });

      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.crashed!.status).toBe("merged");
      expect(state.tasks.crashed!.round).toBe(1);
      expect(state.tasks.blocker!.status).toBe("merged");
      expect(state.tasks.sibling!.status).toBe("merged");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("retries after the configured growing pause, same leg then next leg, spending no round or bound", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: TWO_LEG_ALIASES,
      // 3 real turns (implement, qa, review) + 1 crashed implement. If the
      // crash spent the iteration turn budget, dispatch would drain at 4.
      limits: { infraRetrySeconds: 0.05, turns: 4 },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      let nowMs = 1_000;
      const sleeps: number[] = [];
      let implCalls = 0;

      harness.script(
        (req, ctx) => {
          implCalls += 1;
          if (implCalls <= 3) {
            return fakeTurnResult(req, { stop: CRASH_STOP });
          }
          return writeIntegratedFile(
            req,
            ctx,
            "alpha.txt",
            "alpha succeeded on fallback",
          );
        },
        {
          when: whenTurn({ slug: "alpha", step: "implement" }),
          fallback: true,
        },
      );
      approveReview(harness, { when: whenTurn({ step: "review" }) });

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      runtime.now = () => nowMs;
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));

      const result = await runDispatch(runtime, {
        iteration: 1,
        now: () => nowMs,
        sleep: async (ms) => {
          sleeps.push(ms);
          nowMs += ms;
        },
      });

      expect(result.reason).toBe("boundary");
      expect(result.turns).toBe(3);
      expect(sleeps).toEqual([50]);
      // Turn 1: primary (crash) -> fallback (crash).
      // Turn 2 after 50ms pause (primary latch due): primary (crash) -> fallback (done).
      expect(
        harness.calls
          .filter(
            (call) => call.model.id === "fake-a" || call.model.id === "fake-b",
          )
          .map((call) => call.model.id),
      ).toEqual(["fake-a", "fake-b", "fake-a", "fake-b"]);

      const records = await runtime.store.listRecords();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.alpha!.status).toBe("merged");
      expect(state.tasks.alpha!.round).toBe(1);
      // Both turns hopped from fake-a to fake-b, so they count as glitches,
      // spending zero change requests or failures.
      expect(state.tasks.alpha!.launches.implement).toEqual({
        glitches: 2,
        changeRequests: 0,
        failures: 0,
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("raises the infra signal to stopped-task-settler on a second crash in a row without waiting an extra pause", async () => {
    const { repo, goal } = setupFlowRepo({
      limits: { infraRetrySeconds: 0.05 },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      let settlerCalls = 0;
      const sleeps: number[] = [];

      harness.script((req) => fakeTurnResult(req, { stop: CRASH_STOP }), {
        when: whenTurn({ slug: "alpha", step: "implement" }),
        fallback: true,
      });
      harness.script(
        (req, ctx) => {
          settlerCalls += 1;
          ctx.writeOutcome(
            outcome({
              summary: "stop after two crashes",
              verdict: "reject",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "alpha", step: "stopped-task-settler" }) },
      );

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      scriptStallLeave(harness, ["alpha"], undefined, runtime);
      await writeTask(
        runtime,
        task("alpha", { flow: "just-implement", scope: ["alpha.txt"] }),
      );

      const result = await runDispatch(runtime, {
        iteration: 1,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });

      expect(result.reason).toBe("boundary");
      expect(sleeps).toEqual([50]);
      expect(settlerCalls).toBe(1);

      const records = await runtime.store.listRecords();
      const impls = records.filter(
        (r) =>
          r.slug === "alpha" &&
          r.step === "implement" &&
          r.actor === "agent" &&
          r.iteration === 1,
      );
      expect(impls).toHaveLength(2);
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.alpha!.status).toBe("parked");
      expect(state.tasks.alpha!.cause?.kind).toBe("infra");
      expect(state.tasks.alpha!.cause?.detail).toContain(
        "implement reported crash: exit 1, signal none twice",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("derives the crash repeat across a restart between the first and second crash", async () => {
    const { repo, goal } = setupFlowRepo({
      limits: { infraRetrySeconds: 0.05 },
    });
    try {
      const firstHarness = new FakeHarness({ id: "fake" });
      const signals = createDrainController();
      firstHarness.script(
        (req) => {
          signals.handleSignal("SIGTERM");
          return fakeTurnResult(req, { stop: CRASH_STOP });
        },
        { when: whenTurn({ slug: "alpha", step: "implement" }) },
      );
      const runtime1 = await makeRuntime(repo, goal, { fake: firstHarness });
      await writeTask(
        runtime1,
        task("alpha", { flow: "just-implement", scope: ["alpha.txt"] }),
      );

      const first = await runDispatch(runtime1, { iteration: 1, signals });
      expect(first.reason).toBe("infra");

      const mid = derive(
        await runtime1.store.listTasks(),
        await runtime1.store.listRecords(),
        runtime1.configs.process.flows,
      );
      expect(mid.tasks.alpha!.status).toBe("ready");
      expect(mid.tasks.alpha!.phase).toBe("implement");
      expect(mid.tasks.alpha!.round).toBe(1);
      expect(mid.tasks.alpha!.pendingSignal).toBeUndefined();

      // Restart with a fresh runtime and harness; the second crash raises the signal.
      const secondHarness = new FakeHarness({ id: "fake" });
      let settlerCalls = 0;
      secondHarness.script((req) => fakeTurnResult(req, { stop: CRASH_STOP }), {
        when: whenTurn({ slug: "alpha", step: "implement" }),
      });
      secondHarness.script(
        (req, ctx) => {
          settlerCalls += 1;
          ctx.writeOutcome(
            outcome({
              summary: "stop after restart crash",
              verdict: "reject",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "alpha", step: "stopped-task-settler" }) },
      );
      const runtime2 = await makeRuntime(repo, goal, { fake: secondHarness });
      scriptStallLeave(secondHarness, ["alpha"], undefined, runtime2);
      const second = await runDispatch(runtime2, { iteration: 1 });
      expect(second.reason).toBe("boundary");
      expect(settlerCalls).toBe(1);

      const after = derive(
        await runtime2.store.listTasks(),
        await runtime2.store.listRecords(),
        runtime2.configs.process.flows,
      );
      expect(after.tasks.alpha!.status).toBe("parked");
      expect(after.tasks.alpha!.cause?.kind).toBe("infra");
      expect(after.tasks.alpha!.cause?.detail).toContain(
        "implement reported crash: exit 1, signal none twice",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
