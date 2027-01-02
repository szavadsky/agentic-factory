import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { readLeaseStoreStatus } from "../../src/core/lease-store.js";
import type { Lease } from "../../src/core/lease-store-types.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { admitAction } from "../../src/kernel/dispatch-admit.js";
import type { DispatchState } from "../../src/kernel/dispatch-types.js";
import { stepTarget } from "../../src/kernel/flow-context.js";
import { StepSlots } from "../../src/kernel/flow-step.js";
import {
  declarationsOrThrow,
  semaphoreLimits,
} from "../../src/kernel/semaphores.js";
import {
  acquireAgentSlot,
  releaseSlot,
  tryAcquireScriptSlot,
} from "../../src/kernel/turn-slots.js";
import type {
  Action,
  KernelRuntime,
  State,
  TaskFile,
} from "../../src/kernel/types.js";
import { withLeaseDb } from "../helpers/lease-process.js";
import { leaseHeldCount } from "../helpers/lease-holds.js";
import { slotTestState } from "./dispatch-state-helpers.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";

const BASE_SEMAPHORES = [
  { name: "overall", max: 1 },
  { name: "agent", max: 1 },
  { name: "script", max: 2 },
];

async function flowRuntime(
  opts: {
    semaphores?: { name: string; max: number }[];
    limits?: Record<string, unknown>;
    harnessSemaphores?: Record<string, string>;
    recordGate?: Promise<void>;
  } = {},
): Promise<{
  repo: ReturnType<typeof setupFlowRepo>["repo"];
  runtime: KernelRuntime;
}> {
  const { repo, goal } = setupFlowRepo({
    git: false,
    semaphores: opts.semaphores ?? BASE_SEMAPHORES,
    limits: { overallSemaphore: "overall", ...(opts.limits ?? {}) },
    harnessSemaphores: opts.harnessSemaphores,
    gates: [],
  });
  const runtime = await makeRuntime(
    repo,
    goal,
    { fake: new FakeHarness({ id: "fake" }) },
    { prepareIntegrationCheckout: false },
  );
  // Admission and slot decisions are under test; any background action that
  // reaches worktree or record work stops here, without spawning Git.
  runtime.repoPaths = [];
  const gate = opts.recordGate;
  runtime.store.listRecords = async () => {
    await gate;
    throw new Error("test stopped before record work");
  };
  return { repo, runtime };
}

async function seededTasks(runtime: KernelRuntime): Promise<{
  tasks: TaskFile[];
  snapshot: State;
}> {
  await writeTask(runtime, task("alpha", { type: "fact-finder" }));
  await writeTask(runtime, task("beta", { type: "fact-finder" }));
  const listed = await runtime.store.listTasks();
  const tasks = listed.map((file) => ({
    ...file,
    kind: "spike" as const,
    flow: "fact-find",
    nogit: true,
  }));
  return {
    tasks,
    snapshot: derive(tasks, [], runtime.configs.process.flows),
  };
}

function admit(
  state: DispatchState,
  action: Action & { slug: string },
  tasks: TaskFile[],
  snapshot: State,
): Promise<boolean> {
  return admitAction(
    state,
    action,
    tasks,
    snapshot,
    { slugs: new Map(), gates: new Set() },
    0,
    [],
    new Set(),
  );
}

async function settleActions(state: DispatchState): Promise<void> {
  state.cancelled = true;
  await Promise.allSettled([...state.running.values()].map((r) => r.promise));
  state.cancelled = false;
}

async function waitForCheck(
  check: () => boolean,
  label: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function releaseLease(lease: Lease | undefined): void {
  lease?.releaseSync();
}

describe("script turn slots", () => {
  it("holds only the script semaphore during a step's script-only pre-turn", async () => {
    const gate = Promise.withResolvers<void>();
    const { repo, runtime } = await flowRuntime({
      harnessSemaphores: { fake: "agent" },
      recordGate: gate.promise,
    });
    const dbPath = path.join(repo.dir, "leases.sqlite");
    try {
      const { tasks, snapshot } = await seededTasks(runtime);
      const state = slotTestState(runtime);
      await withLeaseDb(dbPath, async () => {
        const admitted = admit(
          state,
          { kind: "step", slug: "alpha", step: "implement", round: 1 },
          tasks,
          snapshot,
        );
        await admitted;
        await waitForCheck(
          () =>
            leaseHeldCount(dbPath, "script") === 1 &&
            state.running.has("alpha"),
          "script lease held in the pre-turn",
        );
        expect(state.running.has("alpha")).toBe(true);
        expect(leaseHeldCount(dbPath, "agent")).toBe(0);
        expect(leaseHeldCount(dbPath, "overall")).toBe(0);
        await admitted;
        gate.resolve();
        await settleActions(state);
        await waitForCheck(
          () => readLeaseStoreStatus({ dbPath }).holds.length === 0,
          "all leases released",
        );
      });
    } finally {
      gate.resolve();
      cleanupFlowRepo(repo);
    }
  });

  it("keeps script-only turns within the script semaphore limit", async () => {
    const { repo, runtime } = await flowRuntime({
      semaphores: [
        { name: "overall", max: 1 },
        { name: "agent", max: 1 },
        { name: "script", max: 1 },
      ],
    });
    const dbPath = path.join(repo.dir, "leases.sqlite");
    try {
      const { tasks, snapshot } = await seededTasks(runtime);
      const state = slotTestState(runtime);
      await withLeaseDb(dbPath, async () => {
        const holder = await tryAcquireScriptSlot(runtime);
        expect(holder).toBeDefined();
        const blocked = admit(
          state,
          { kind: "checks", slug: "alpha" },
          tasks,
          snapshot,
        );
        await blocked;
        expect(state.running.has("alpha")).toBe(false);
        releaseLease(holder);
        const admitted = admit(
          state,
          { kind: "checks", slug: "beta" },
          tasks,
          snapshot,
        );
        await admitted;
        expect(state.running.has("beta")).toBe(true);
        await settleActions(state);
        await waitForCheck(
          () => readLeaseStoreStatus({ dbPath }).holds.length === 0,
          "script lease released",
        );
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("admits another task's agent phase while a task is in its script-only pre-turn", async () => {
    const gate = Promise.withResolvers<void>();
    const { repo, runtime } = await flowRuntime({
      harnessSemaphores: { fake: "agent" },
      recordGate: gate.promise,
    });
    const dbPath = path.join(repo.dir, "leases.sqlite");
    try {
      const { tasks, snapshot } = await seededTasks(runtime);
      const state = slotTestState(runtime);
      await withLeaseDb(dbPath, async () => {
        await admit(
          state,
          { kind: "step", slug: "alpha", step: "implement", round: 1 },
          tasks,
          snapshot,
        );
        const second = admit(
          state,
          { kind: "step", slug: "beta", step: "implement", round: 1 },
          tasks,
          snapshot,
        );
        await second;
        await waitForCheck(
          () =>
            leaseHeldCount(dbPath, "script") === 2 &&
            state.running.has("alpha") &&
            state.running.has("beta"),
          "both pre-turns hold script",
        );
        expect(state.running.has("alpha")).toBe(true);
        expect(state.running.has("beta")).toBe(true);
        expect(leaseHeldCount(dbPath, "agent")).toBe(0);
        expect(leaseHeldCount(dbPath, "overall")).toBe(0);

        const beta = tasks.find((candidate) => candidate.slug === "beta");
        const betaState = snapshot.tasks.beta;
        if (beta === undefined || betaState === undefined)
          throw new Error("missing beta");
        const lease = await acquireAgentSlot(
          runtime,
          stepTarget(runtime, beta, betaState, "implement", []),
          [],
        );
        expect(lease).toBeDefined();
        expect(leaseHeldCount(dbPath, "agent")).toBe(1);
        expect(leaseHeldCount(dbPath, "overall")).toBe(1);
        expect(leaseHeldCount(dbPath, "script")).toBe(2);
        releaseSlot(lease?.release);
        expect(leaseHeldCount(dbPath, "agent")).toBe(0);
        expect(leaseHeldCount(dbPath, "overall")).toBe(0);
        gate.resolve();
        await settleActions(state);
        await waitForCheck(
          () => readLeaseStoreStatus({ dbPath }).holds.length === 0,
          "all leases released",
        );
      });
    } finally {
      gate.resolve();
      cleanupFlowRepo(repo);
    }
  });

  it("still serializes agent turns at the agent semaphore limit", async () => {
    const { repo, runtime } = await flowRuntime({
      harnessSemaphores: { fake: "agent" },
    });
    const dbPath = path.join(repo.dir, "leases.sqlite");
    try {
      const { tasks, snapshot } = await seededTasks(runtime);
      const alpha = tasks.find((candidate) => candidate.slug === "alpha");
      const alphaState = snapshot.tasks.alpha;
      if (alpha === undefined || alphaState === undefined)
        throw new Error("missing alpha");
      const target = stepTarget(runtime, alpha, alphaState, "implement", []);
      await withLeaseDb(dbPath, async () => {
        const first = await acquireAgentSlot(runtime, target, []);
        expect(first).toBeDefined();
        expect(leaseHeldCount(dbPath, "agent")).toBe(1);
        expect(leaseHeldCount(dbPath, "overall")).toBe(1);
        let secondDone = false;
        const second = acquireAgentSlot(runtime, target, []).then((lease) => {
          secondDone = true;
          return lease;
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(secondDone).toBe(false);
        expect(leaseHeldCount(dbPath, "agent")).toBe(1);
        releaseSlot(first?.release);
        const secondLease = await second;
        expect(secondDone).toBe(true);
        expect(secondLease).toBeDefined();
        expect(leaseHeldCount(dbPath, "agent")).toBe(1);
        expect(leaseHeldCount(dbPath, "overall")).toBe(1);
        releaseSlot(secondLease?.release);
        expect(leaseHeldCount(dbPath, "agent")).toBe(0);
        expect(leaseHeldCount(dbPath, "overall")).toBe(0);
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("releases the script lease while waiting for an agent lease", async () => {
    const { repo, runtime } = await flowRuntime({
      semaphores: [
        { name: "overall", max: 1 },
        { name: "agent", max: 1 },
        { name: "script", max: 1 },
      ],
      harnessSemaphores: { fake: "agent" },
    });
    const dbPath = path.join(repo.dir, "leases.sqlite");
    try {
      const { tasks, snapshot } = await seededTasks(runtime);
      const alpha = tasks.find((candidate) => candidate.slug === "alpha");
      const alphaState = snapshot.tasks.alpha;
      if (alpha === undefined || alphaState === undefined)
        throw new Error("missing alpha");
      const target = stepTarget(runtime, alpha, alphaState, "implement", []);
      await withLeaseDb(dbPath, async () => {
        const busy = await acquireAgentSlot(runtime, target, []);
        const script = await tryAcquireScriptSlot(runtime);
        expect(script).toBeDefined();
        const slots = new StepSlots(runtime, undefined, undefined, script);
        try {
          let entered = false;
          expect(
            await slots.enterAgent(target, () => {
              entered = true;
            }),
          ).toBe(true);
          expect(entered).toBe(true);
          expect(leaseHeldCount(dbPath, "script")).toBe(0);
          expect(leaseHeldCount(dbPath, "agent")).toBe(1);
          const tier = slots.currentLease();
          expect(tier).toBeUndefined();
          let waited = false;
          const waiting = slots.useTier(target.tiers[0]!).then(() => {
            waited = true;
          });
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(waited).toBe(false);
          releaseSlot(busy?.release);
          await waiting;
          expect(slots.currentLease()).toBeDefined();
          expect(leaseHeldCount(dbPath, "agent")).toBe(1);
          expect(leaseHeldCount(dbPath, "overall")).toBe(1);
          await slots.enterScript();
          expect(leaseHeldCount(dbPath, "agent")).toBe(0);
          expect(leaseHeldCount(dbPath, "overall")).toBe(0);
          expect(leaseHeldCount(dbPath, "script")).toBe(1);
        } finally {
          releaseSlot(busy?.release);
          slots.dispose();
        }
        expect(leaseHeldCount(dbPath, "script")).toBe(0);
        expect(leaseHeldCount(dbPath, "agent")).toBe(0);
        expect(leaseHeldCount(dbPath, "overall")).toBe(0);
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("takes an unrelated agent lease while the script semaphore is full", async () => {
    const { repo, runtime } = await flowRuntime({
      semaphores: [
        { name: "overall", max: 1 },
        { name: "agent", max: 1 },
        { name: "script", max: 1 },
      ],
      harnessSemaphores: { fake: "agent" },
    });
    const dbPath = path.join(repo.dir, "leases.sqlite");
    try {
      const { tasks, snapshot } = await seededTasks(runtime);
      const alpha = tasks.find((candidate) => candidate.slug === "alpha");
      const alphaState = snapshot.tasks.alpha;
      if (alpha === undefined || alphaState === undefined)
        throw new Error("missing alpha");
      const target = stepTarget(runtime, alpha, alphaState, "implement", []);
      await withLeaseDb(dbPath, async () => {
        const script = await tryAcquireScriptSlot(runtime);
        expect(script).toBeDefined();
        expect(await tryAcquireScriptSlot(runtime)).toBeUndefined();
        const agent = await acquireAgentSlot(runtime, target, []);
        expect(agent).toBeDefined();
        expect(leaseHeldCount(dbPath, "agent")).toBe(1);
        releaseSlot(agent?.release);
        releaseLease(script);
        expect(leaseHeldCount(dbPath, "agent")).toBe(0);
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("gives configs without a script declaration the implicit default", async () => {
    const { repo, runtime } = await flowRuntime({
      semaphores: [{ name: "overall", max: 1 }],
    });
    try {
      expect(
        semaphoreLimits(declarationsOrThrow(runtime.configs)).limit("script"),
      ).toBe(8);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("uses the configured script semaphore name and its declared max", async () => {
    const { repo, runtime } = await flowRuntime({
      semaphores: [
        { name: "overall", max: 1 },
        { name: "custom-script", max: 2 },
      ],
      limits: { scriptSemaphore: "custom-script" },
    });
    try {
      const limits = semaphoreLimits(declarationsOrThrow(runtime.configs));
      expect(limits.limit("custom-script")).toBe(2);
      expect(limits.limit("script")).toBeUndefined();
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("keeps the last quarter of script permits for progress work when a checks turn asks", async () => {
    const { repo, runtime } = await flowRuntime({
      semaphores: [
        { name: "overall", max: 1 },
        { name: "script", max: 8 },
      ],
    });
    const dbPath = path.join(repo.dir, "leases.sqlite");
    try {
      await withLeaseDb(dbPath, async () => {
        const held: Lease[] = [];
        for (let i = 0; i < 6; i += 1) {
          const slot = await tryAcquireScriptSlot(runtime);
          expect(slot).toBeDefined();
          if (slot !== undefined) held.push(slot);
        }
        expect(
          await tryAcquireScriptSlot(runtime, { reserveForProgress: true }),
        ).toBeUndefined();
        const extra = await tryAcquireScriptSlot(runtime);
        expect(extra).toBeDefined();
        if (extra !== undefined) held.push(extra);
        for (const slot of held) releaseLease(slot);
        expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("says no to a script take while STOP is present", async () => {
    const { repo, runtime } = await flowRuntime({
      semaphores: [{ name: "script", max: 2 }],
    });
    const dbPath = path.join(repo.dir, "leases.sqlite");
    try {
      await withLeaseDb(dbPath, async () => {
        fs.writeFileSync(path.join(runtime.paths.goalDir, "STOP"), "");
        expect(await tryAcquireScriptSlot(runtime)).toBeUndefined();
        const status = readLeaseStoreStatus({ dbPath });
        expect(status.holds).toHaveLength(0);
        expect(status.waiting).toHaveLength(0);
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
