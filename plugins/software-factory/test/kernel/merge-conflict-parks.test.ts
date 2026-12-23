import { describe, expect, it } from "bun:test";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { forwardedConcerns } from "../../src/kernel/context-pack.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { cause } from "./helpers.js";
import {
  type ConflictScope,
  dispatchConflict,
  gatedRepo,
  recordsOf,
  scriptImplement,
  scriptStewardResolve,
  stateOf,
  stewardTurns,
} from "./merge-conflict-parks-helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  scriptStallLeave,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

async function handsOffToStewardPart1(
  repo: TmpRepo,
  goal: string,
  checkout: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  scriptImplement(harness, "task", "conflict.txt", "task");
  harness.script(scriptStewardResolve("steward-resolved"), {
    when: whenTurn({ step: "steward" }),
  });
  const scope = await dispatchConflict(
    repo,
    goal,
    checkout,
    harness,
    {
      task: ["conflict.txt"],
    },
    (runtime) => {
      runtime.configs.run.onInfra = "stop";
    },
  );
  return { scope, records: await recordsOf(scope) };
}

async function handsOffToStewardPart2(
  scope: ConflictScope,
  records: Awaited<ReturnType<typeof recordsOf>>,
) {
  const state = await stateOf(scope);
  // The in-flow resolve turn never ran; the merge conflict is the park.
  expect(
    records.filter(
      (r) => r.slug === "task" && r.step === "resolve" && r.actor === "agent",
    ),
  ).toHaveLength(0);
  const park = records.find((r) => r.slug === "task" && r.step === "park");
  expect(park?.cause).toEqual(cause("conflict: conflict.txt"));
  // The wave-end steward was invoked and landed the resolution.
  expect(stewardTurns(records)).toHaveLength(1);
  expect(state.tasks.task!.status).toBe("merged");
  expect(
    scope.repo.git(["show", "factory/demo:conflict.txt"]).stdout.trim(),
  ).toBe("steward-resolved");
}

async function parksWhenStewardCannotSettlePart1(
  repo: TmpRepo,
  goal: string,
  checkout: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  scriptImplement(harness, "task", "conflict.txt", "task");
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "steward could not settle" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "steward" }) },
  );
  let runtime: KernelRuntime | undefined;
  scriptStallLeave(harness, ["task"], undefined, () => runtime);
  const scope = await dispatchConflict(
    repo,
    goal,
    checkout,
    harness,
    { task: ["conflict.txt"] },
    (started) => {
      runtime = started;
      started.configs.run.onInfra = "stop";
    },
  );
  return { scope, records: await recordsOf(scope) };
}

async function parksWhenStewardCannotSettlePart2(
  scope: ConflictScope,
  records: Awaited<ReturnType<typeof recordsOf>>,
) {
  const state = await stateOf(scope);
  expect(state.tasks.task!.status).toBe("parked");
  expect(state.tasks.task!.cause).toEqual(cause("conflict: conflict.txt"));
  expect(stewardTurns(records)).toHaveLength(1);
  expect(
    forwardedConcerns(records).filter((c) =>
      c.text.startsWith("steward: task unmerged"),
    ),
  ).toHaveLength(1);
}

async function routesOnlyTheConflictPart1(
  repo: TmpRepo,
  goal: string,
  checkout: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  scriptImplement(harness, "alpha", "conflict.txt", "alpha");
  scriptImplement(harness, "beta", "clean.txt", "beta");
  harness.script(scriptStewardResolve("steward-resolved"), {
    when: whenTurn({ step: "steward" }),
  });
  const scope = await dispatchConflict(
    repo,
    goal,
    checkout,
    harness,
    {
      alpha: ["conflict.txt"],
      beta: ["clean.txt"],
    },
    (runtime) => {
      runtime.configs.run.onInfra = "stop";
    },
  );
  return { scope, records: await recordsOf(scope) };
}

async function routesOnlyTheConflictPart2(
  scope: ConflictScope,
  records: Awaited<ReturnType<typeof recordsOf>>,
) {
  const state = await stateOf(scope);
  // The clean task never parks and never reaches the steward; the conflicted
  // one does both.
  expect(records.filter((r) => r.slug === "beta" && r.step === "park")).toEqual(
    [],
  );
  expect(stewardTurns(records).map((r) => r.slug)).toEqual(["alpha"]);
  expect(state.tasks.alpha!.status).toBe("merged");
  expect(state.tasks.beta!.status).toBe("merged");
  expect(
    scope.repo.git(["show", "factory/demo:conflict.txt"]).stdout.trim(),
  ).toBe("steward-resolved");
  expect(scope.repo.git(["show", "factory/demo:clean.txt"]).stdout.trim()).toBe(
    "beta",
  );
}

function registerHandsOff(): void {
  it("parks a conflict the resolve turn could not take, then the wave-end steward lands it", async () => {
    const { repo, goal } = gatedRepo();
    const checkout = goalCheckout(repo, goal);
    try {
      const { scope, records } = await handsOffToStewardPart1(
        repo,
        goal,
        checkout,
      );
      await handsOffToStewardPart2(scope, records);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 180_000);
}

function registerParksWithSteward(): void {
  it("ends parked on the conflict when the wave-end steward cannot settle it", async () => {
    const { repo, goal } = gatedRepo();
    const checkout = goalCheckout(repo, goal);
    try {
      const { scope, records } = await parksWhenStewardCannotSettlePart1(
        repo,
        goal,
        checkout,
      );
      expect(scope.reason).toBe("boundary");
      await parksWhenStewardCannotSettlePart2(scope, records);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 180_000);
}

function registerRoutesOnlyTheConflict(): void {
  it("routes only the conflicted task of a wave to the steward", async () => {
    const { repo, goal } = gatedRepo({ overallSemaphore: "overall" }, [
      { name: "overall", max: 2 },
    ]);
    const checkout = goalCheckout(repo, goal);
    try {
      const { scope, records } = await routesOnlyTheConflictPart1(
        repo,
        goal,
        checkout,
      );
      expect(scope.reason).toBe("boundary");
      await routesOnlyTheConflictPart2(scope, records);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 180_000);
}

describe("merge-conflict-parks", () => {
  registerHandsOff();

  registerParksWithSteward();

  registerRoutesOnlyTheConflict();
});
