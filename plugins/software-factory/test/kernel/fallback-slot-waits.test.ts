import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { AcquireAborted } from "../../src/core/semaphores.js";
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
import { semaphoresFor } from "../../src/kernel/semaphores.js";
import { createDrainController } from "../../src/kernel/signals.js";
import { acquireAgentSlot } from "../../src/kernel/turn-slots.js";
import { noBound } from "../helpers/consult-bound.js";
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
  try {
    const slots: TierSlotUse = {
      tryUseTier: () => false,
      useTier: async () => {
        fs.writeFileSync(
          path.join(t.runtime.paths.goalDir, "STOP"),
          "stop\n",
          "utf8",
        );
      },
    };
    const result = await runTurn(t, { tierSlots: slots });
    expect(result.record.stop).toEqual({ kind: "cancelled" });
    expect(result.outcome).toBeUndefined();
    expect(t.a.calls).toHaveLength(0);
  } finally {
    cleanupFlowRepo(t.repo);
  }
}

async function boundaryStopBeforeFirstCallIsStoppedByFile(): Promise<void> {
  const fx = await boundaryFixture({
    tasks: [task("alpha"), task("beta", { deps: ["alpha"] })],
  });
  try {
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
  } finally {
    cleanupFlowRepo(fx.repo);
  }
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
  try {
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
    const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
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
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function repairWaitsOnSessionTier(): Promise<void> {
  const t = await tierRuntime({
    harness: "a",
    model: "ma",
    subscription: "pool-a",
    fallbacks: [{ harness: "b", model: "mb", subscription: "pool-b" }],
  });
  try {
    const semaphores = semaphoresFor(t.runtime.configs);
    const originalAcquire = semaphores.acquire;
    const originalTryAcquire = semaphores.tryAcquire;
    let heldA: (() => void) | undefined;
    let waitedOnA = false;
    let armHold = true;
    semaphores.acquire = (names, signal, timeoutMs) => {
      if (heldA !== undefined && names.includes("pool-a")) {
        waitedOnA = true;
        heldA();
        heldA = undefined;
      }
      return originalAcquire.call(semaphores, names, signal, timeoutMs);
    };
    semaphores.tryAcquire = (names) => {
      const hold = originalTryAcquire.call(semaphores, names);
      if (hold === undefined || !names.includes("pool-a") || !armHold)
        return hold;
      armHold = false;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        hold();
        heldA = originalTryAcquire.call(semaphores, ["pool-a"]);
      };
    };
    t.a.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome(
            req.session
              ? { summary: "repaired", verdict: "approve" }
              : { summary: "first" },
          ),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "implement" }), fallback: true },
    );
    t.b.script(
      (req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "on fallback" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "implement" }), fallback: true },
    );
    try {
      const result = await runTurn(t, { expectation: "review" });
      expect(waitedOnA).toBe(true);
      expect(result.record.stop).toEqual({ kind: "done" });
      expect(result.record.model).toEqual({ id: "ma" });
      expect(result.outcome?.summary).toBe("repaired");
      expect(t.a.calls).toHaveLength(2);
      expect(t.a.calls[1]?.session).toBeDefined();
      expect(t.b.calls).toHaveLength(0);
    } finally {
      semaphores.acquire = originalAcquire;
      semaphores.tryAcquire = originalTryAcquire;
      heldA?.();
    }
  } finally {
    cleanupFlowRepo(t.repo);
  }
}

async function queuedFallbackAbortsOnSecondSignal(): Promise<void> {
  const t = await tierRuntime({
    harness: "a",
    model: "ma",
    fallbacks: [{ harness: "b", model: "mb", subscription: "pool-b" }],
  });
  try {
    const semaphores = semaphoresFor(t.runtime.configs);
    const controller = createDrainController(() => Promise.resolve());
    t.runtime.signals = controller;
    t.a.script((req) => fakeTurnResult(req, refusal()), {
      when: whenTurn({ step: "implement" }),
      fallback: true,
    });
    t.b.script(
      (req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "must not run" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "implement" }), fallback: true },
    );
    const heldB = semaphores.tryAcquire(["pool-b"]);
    expect(heldB).toBeDefined();
    if (heldB === undefined) throw new Error("pool-b busy");
    let releaseHeld = () => {
      heldB();
    };
    const originalAcquire = semaphores.acquire;
    let waiting!: () => void;
    const onWait = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    semaphores.acquire = (names, signal, timeoutMs) => {
      if (names.includes("pool-b")) waiting();
      return originalAcquire.call(semaphores, names, signal, timeoutMs);
    };
    try {
      const turn = runTurn(t);
      await onWait;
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
        releaseHeld();
        releaseHeld = () => {};
        await turn;
      }
      expect(raced.settled).toBe(true);
      if (raced.settled) {
        expect(raced.record.record.stop).toEqual({ kind: "cancelled" });
        expect(raced.record.outcome).toBeUndefined();
      }
      expect(t.b.calls).toHaveLength(0);
    } finally {
      semaphores.acquire = originalAcquire;
      releaseHeld();
    }
  } finally {
    cleanupFlowRepo(t.repo);
  }
}

async function leaseTierWaitAborts(): Promise<void> {
  const t = await tierRuntime({
    harness: "a",
    model: "ma",
    fallbacks: [{ harness: "b", model: "mb", subscription: "pool-b" }],
  });
  try {
    const target = resolveTurn(t.runtime, "implementer", "implementer");
    const lease = await acquireAgentSlot(t.runtime, target, []);
    expect(lease).toBeDefined();
    if (lease === undefined) throw new Error("no lease");
    const semaphores = semaphoresFor(t.runtime.configs);
    const heldB = semaphores.tryAcquire(["pool-b"]);
    expect(heldB).toBeDefined();
    const controller = createDrainController(() => Promise.resolve());
    try {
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
        expect(outcome.err).toBeInstanceOf(AcquireAborted);
    } finally {
      heldB?.();
      lease.release();
    }
  } finally {
    cleanupFlowRepo(t.repo);
  }
}

describe("fallback slot waits and stops", () => {
  it(
    "records STOP before the first call as cancelled, not unavailable quota",
    stopBeforeFirstCallIsCancelled,
    60_000,
  );
  it(
    "maps a boundary STOP before its first turn call to stopped-by-file",
    boundaryStopBeforeFirstCallIsStoppedByFile,
    120_000,
  );
  it(
    "maps a task STOP before its first call to the stop-file dispatch result",
    taskStopBeforeFirstCallReportsStopFile,
    60_000,
  );
  it(
    "waits on the session tier during repair when its slot is busy",
    repairWaitsOnSessionTier,
    60_000,
  );
  it(
    "aborts a queued fallback on the second drain signal",
    queuedFallbackAbortsOnSecondSignal,
    60_000,
  );
  it(
    "rejects a lease tier wait when the drain signal aborts",
    leaseTierWaitAborts,
    60_000,
  );
});
