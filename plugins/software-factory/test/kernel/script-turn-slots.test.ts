import { describe, expect, it } from "bun:test";
import { Semaphores } from "../../src/core/semaphores.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { admitAction } from "../../src/kernel/dispatch-admit.js";
import type { DispatchState } from "../../src/kernel/dispatch-types.js";
import { stepTarget } from "../../src/kernel/flow-context.js";
import { LiveSteerSessions } from "../../src/kernel/sessions.js";
import { semaphoresFor } from "../../src/kernel/semaphores.js";
import { createSlotWake } from "../../src/kernel/slot-wake.js";
import { StepSlots } from "../../src/kernel/flow-step.js";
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
import { noBound } from "../helpers/consult-bound.js";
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
  runtime.store.listRecords = async () => {
    throw new Error("test stopped before record work");
  };
  return { repo, runtime };
}

function slotTestState(runtime: KernelRuntime): DispatchState {
  return {
    runtime,
    opts: { ...noBound },
    iteration: 1,
    taskTurnsStarted: 0,
    planCheckFindings: [],
    running: new Map(),
    started: new Set(),
    infra: new Map(),
    infraConsultedSlugs: new Set(),
    cancelled: false,
    epicDrains: new Map(),
    epicConsultsInFlight: new Set(),
    boundarySteers: new Set(),
    seenSteers: new Set(),
    holds: [],
    liveSteers: new LiveSteerSessions(),
    slotWake: createSlotWake(),
    sleep: async () => {},
    now: Date.now,
    launchStartedAt: 0,
    launchSeqAfter: 0,
  };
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

/** Starts admission synchronously; the caller inspects slots before microtasks. */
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

describe("script turn slots", () => {
  it("holds only the script semaphore during a step's script-only pre-turn", async () => {
    const { repo, runtime } = await flowRuntime({
      harnessSemaphores: { fake: "agent" },
    });
    try {
      const { tasks, snapshot } = await seededTasks(runtime);
      const state = slotTestState(runtime);
      const semaphores = semaphoresFor(runtime.configs);
      const admitted = admit(
        state,
        { kind: "step", slug: "alpha", step: "implement", round: 1 },
        tasks,
        snapshot,
      );
      expect(state.running.has("alpha")).toBe(true);
      expect(semaphores.held("script")).toBe(1);
      expect(semaphores.held("agent")).toBe(0);
      expect(semaphores.held("overall")).toBe(0);
      await admitted;
      await settleActions(state);
      expect(semaphores.held("script")).toBe(0);
      expect(semaphores.held("agent")).toBe(0);
      expect(semaphores.held("overall")).toBe(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("keeps script-only turns within the script semaphore limit", async () => {
    const { repo, runtime } = await flowRuntime({
      semaphores: [
        { name: "overall", max: 1 },
        { name: "agent", max: 1 },
        { name: "script", max: 1 },
      ],
    });
    try {
      const { tasks, snapshot } = await seededTasks(runtime);
      const state = slotTestState(runtime);
      const semaphores = semaphoresFor(runtime.configs);
      const first = admit(
        state,
        { kind: "checks", slug: "alpha" },
        tasks,
        snapshot,
      );
      expect(state.running.has("alpha")).toBe(true);
      expect(semaphores.held("script")).toBe(1);
      const blocked = admit(
        state,
        { kind: "checks", slug: "beta" },
        tasks,
        snapshot,
      );
      expect(state.running.has("beta")).toBe(false);
      await first;
      await blocked;
      await settleActions(state);
      expect(semaphores.held("script")).toBe(0);
      const admitted = admit(
        state,
        { kind: "checks", slug: "beta" },
        tasks,
        snapshot,
      );
      expect(state.running.has("beta")).toBe(true);
      expect(semaphores.held("script")).toBe(1);
      await admitted;
      await settleActions(state);
      expect(semaphores.held("script")).toBe(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("admits another task's agent phase while a task is in its script-only pre-turn", async () => {
    const { repo, runtime } = await flowRuntime({
      harnessSemaphores: { fake: "agent" },
    });
    try {
      const { tasks, snapshot } = await seededTasks(runtime);
      const state = slotTestState(runtime);
      const semaphores = semaphoresFor(runtime.configs);
      const first = admit(
        state,
        { kind: "step", slug: "alpha", step: "implement", round: 1 },
        tasks,
        snapshot,
      );
      expect(state.running.has("alpha")).toBe(true);
      expect(semaphores.held("script")).toBe(1);
      expect(semaphores.held("agent")).toBe(0);
      expect(semaphores.held("overall")).toBe(0);

      const second = admit(
        state,
        { kind: "step", slug: "beta", step: "implement", round: 1 },
        tasks,
        snapshot,
      );
      expect(state.running.has("beta")).toBe(true);
      expect(semaphores.held("script")).toBe(2);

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
      expect(semaphores.held("agent")).toBe(1);
      expect(semaphores.held("overall")).toBe(1);
      expect(semaphores.held("script")).toBe(2);
      releaseSlot(lease?.release);
      expect(semaphores.held("agent")).toBe(0);
      expect(semaphores.held("overall")).toBe(0);
      await first;
      await second;
      await settleActions(state);
      expect(semaphores.held("script")).toBe(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("still serializes agent turns at the agent semaphore limit", async () => {
    const { repo, runtime } = await flowRuntime({
      harnessSemaphores: { fake: "agent" },
    });
    try {
      const { tasks, snapshot } = await seededTasks(runtime);
      const semaphores = semaphoresFor(runtime.configs);
      const alpha = tasks.find((candidate) => candidate.slug === "alpha");
      const alphaState = snapshot.tasks.alpha;
      if (alpha === undefined || alphaState === undefined)
        throw new Error("missing alpha");
      const target = stepTarget(runtime, alpha, alphaState, "implement", []);
      const first = await acquireAgentSlot(runtime, target, []);
      expect(first).toBeDefined();
      expect(semaphores.held("agent")).toBe(1);
      expect(semaphores.held("overall")).toBe(1);
      let secondDone = false;
      const second = acquireAgentSlot(runtime, target, []).then((lease) => {
        secondDone = true;
        return lease;
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(secondDone).toBe(false);
      expect(semaphores.held("agent")).toBe(1);
      releaseSlot(first?.release);
      const secondLease = await second;
      expect(secondDone).toBe(true);
      expect(secondLease).toBeDefined();
      expect(semaphores.held("agent")).toBe(1);
      expect(semaphores.held("overall")).toBe(1);
      releaseSlot(secondLease?.release);
      expect(semaphores.held("agent")).toBe(0);
      expect(semaphores.held("overall")).toBe(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("releases the script slot while waiting for an agent slot", async () => {
    const { repo, runtime } = await flowRuntime({
      semaphores: [
        { name: "overall", max: 1 },
        { name: "agent", max: 1 },
        { name: "script", max: 1 },
      ],
      harnessSemaphores: { fake: "agent" },
    });
    try {
      const { tasks, snapshot } = await seededTasks(runtime);
      const semaphores = semaphoresFor(runtime.configs);
      const alpha = tasks.find((candidate) => candidate.slug === "alpha");
      const alphaState = snapshot.tasks.alpha;
      if (alpha === undefined || alphaState === undefined)
        throw new Error("missing alpha");
      const target = stepTarget(runtime, alpha, alphaState, "implement", []);
      const busy = await acquireAgentSlot(runtime, target, []);
      const script = tryAcquireScriptSlot(runtime);
      expect(script).toBeDefined();
      const slots = new StepSlots(runtime, undefined, undefined, script);
      try {
        let entered = false;
        const waiting = slots.enterAgent(target, () => {
          entered = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(entered).toBe(false);
        expect(semaphores.held("script")).toBe(0);
        expect(semaphores.held("agent")).toBe(1);
        releaseSlot(busy?.release);
        await waiting;
        expect(entered).toBe(true);
        expect(semaphores.held("agent")).toBe(1);
        expect(semaphores.held("overall")).toBe(1);
        await slots.enterScript();
        expect(semaphores.held("agent")).toBe(0);
        expect(semaphores.held("overall")).toBe(0);
        expect(semaphores.held("script")).toBe(1);
      } finally {
        slots.dispose();
      }
      expect(semaphores.held("script")).toBe(0);
      expect(semaphores.held("agent")).toBe(0);
      expect(semaphores.held("overall")).toBe(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("grants a fitting waiter without waiting behind a blocked unrelated waiter", async () => {
    const semaphores = new Semaphores([
      { name: "script", max: 1 },
      { name: "agent", max: 1 },
    ]);
    const script = semaphores.tryAcquire(["script"]);
    const agent = semaphores.tryAcquire(["agent"]);
    expect(script).toBeDefined();
    expect(agent).toBeDefined();
    let scriptDone = false;
    let agentDone = false;
    const waitingScript = semaphores.acquire(["script"]).then((release) => {
      scriptDone = true;
      return release;
    });
    const waitingAgent = semaphores.acquire(["agent"]).then((release) => {
      agentDone = true;
      return release;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(scriptDone).toBe(false);
    expect(agentDone).toBe(false);
    releaseSlot(agent);
    const agentLease = await waitingAgent;
    expect(agentDone).toBe(true);
    expect(scriptDone).toBe(false);
    releaseSlot(agentLease);
    releaseSlot(script);
    const scriptLease = await waitingScript;
    expect(scriptDone).toBe(true);
    releaseSlot(scriptLease);
    expect(semaphores.held("script")).toBe(0);
    expect(semaphores.held("agent")).toBe(0);
  });

  it("gives configs without a script declaration the implicit default", async () => {
    const { repo, runtime } = await flowRuntime({
      semaphores: [{ name: "overall", max: 1 }],
    });
    try {
      expect(semaphoresFor(runtime.configs).limit("script")).toBe(8);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("uses the configured script semaphore name and its declared max", async () => {
    const { repo, runtime } = await flowRuntime({
      semaphores: [
        { name: "overall", max: 1 },
        { name: "custom-script", max: 2 },
      ],
      limits: { scriptSemaphore: "custom-script" },
    });
    try {
      const semaphores = semaphoresFor(runtime.configs);
      expect(semaphores.limit("custom-script")).toBe(2);
      expect(semaphores.limit("script")).toBeUndefined();
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("keeps the last quarter of script permits for progress work when a checks turn asks", async () => {
    const { repo, runtime } = await flowRuntime({
      semaphores: [
        { name: "overall", max: 1 },
        { name: "script", max: 8 },
      ],
    });
    try {
      const releaseHeld = (slot: unknown) => {
        if (typeof slot === "function") {
          releaseSlot(slot as () => void);
        } else if (
          slot !== null &&
          typeof slot === "object" &&
          "release" in slot
        ) {
          releaseSlot((slot as { release?: () => void }).release);
        }
      };
      const held: (ReturnType<typeof tryAcquireScriptSlot> | undefined)[] = [];
      for (let i = 0; i < 6; i += 1) {
        const slot = tryAcquireScriptSlot(runtime);
        expect(slot).toBeDefined();
        held.push(slot);
      }
      // 6 held of 8: the last quarter (2 permits) is reserved, so a
      // progress/checks turn asking for a reserved permit is turned away
      // while a plain script turn can still take one.
      expect(tryAcquireScriptSlot(runtime, true)).toBeUndefined();
      const extra = tryAcquireScriptSlot(runtime);
      expect(extra).toBeDefined();
      held.push(extra);
      for (const slot of held) {
        releaseHeld(slot);
      }
      const progress = tryAcquireScriptSlot(runtime, true);
      expect(progress).toBeDefined();
      releaseHeld(progress);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
