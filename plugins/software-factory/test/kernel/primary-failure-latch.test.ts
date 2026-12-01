import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { TurnRequest } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { runGoal } from "../../src/kernel/launch.js";
import { quotaPoolsPath } from "../../src/kernel/quota-pools.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { testPriceSource } from "../helpers/price-source.js";
import { cleanup, makeGoal, writePlan } from "./e2e-helpers.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  type FlowRepoOptions,
  makeRuntime,
  outcome,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { noBound } from "../helpers/consult-bound.js";

const BASE_ALIASES: NonNullable<FlowRepoOptions["aliases"]> = {
  architect: { harness: "b", model: "mb-arch" },
  pm: { harness: "b", model: "mb-pm" },
  digest: { harness: "b", model: "mb-digest" },
  reviewer: { harness: "b", model: "mb-review" },
  steward: { harness: "b", model: "mb-steward" },
  "plan-checker": { harness: "b", model: "mb-check" },
  intent: { harness: "b", model: "mb-intent" },
  "plan-reviewer": { harness: "b", model: "mb-plan-review" },
  "pack-preparer": { harness: "b", model: "mb-pack-prep" },
};

function implementHandler(summary = "implemented") {
  return (req: TurnRequest, ctx: { writeOutcome(v: unknown): void }) => {
    const name = `${path.basename(req.cwd!)}.txt`;
    fs.writeFileSync(path.join(req.cwd!, name), "done\n", "utf8");
    ctx.writeOutcome(outcome({ summary }));
    return fakeTurnResult(req);
  };
}

function approveReview(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "approved", verdict: "approve" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "review" }), fallback: true },
  );
}

function effortNotFoundStop(req: TurnRequest) {
  return fakeTurnResult(req, {
    stop: { kind: "infra", cause: "crash", details: "effort not found" },
  });
}

async function onePrimaryAttemptAcrossNTurns(): Promise<void> {
  const { repo, goal } = setupFlowRepo({
    limits: {},
    aliases: {
      ...BASE_ALIASES,
      implementer: {
        harness: "a",
        model: "ma",
        effort: "deep",
        fallbacks: [{ harness: "b", model: "mb" }],
      },
    },
  });
  try {
    const a = new FakeHarness({ id: "a" });
    const b = new FakeHarness({ id: "b" });
    a.script(effortNotFoundStop, {
      when: whenTurn({ step: "implement" }),
      fallback: true,
    });
    b.script(implementHandler("delivered on fallback"), {
      when: whenTurn({ step: "implement" }),
      fallback: true,
    });
    approveReview(b);

    const runtime = await makeRuntime(repo, goal, { a, b });
    for (const slug of ["alpha", "beta", "gamma"]) {
      await writeTask(runtime, task(slug, { scope: [`${slug}.txt`] }));
    }

    const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
    expect(result.reason).toBe("boundary");

    const state = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    expect(state.tasks.alpha?.status).toBe("merged");
    expect(state.tasks.beta?.status).toBe("merged");
    expect(state.tasks.gamma?.status).toBe("merged");

    // Primary leg failed once on Turn 1 and stayed latched on fallback across all 3 turns.
    expect(a.calls).toHaveLength(1);
    const implOnB = b.calls.filter((call) => call.model.id === "mb");
    expect(implOnB).toHaveLength(3);
    expect(resolveTurn(runtime, "implementer", "implementer").harness.id).toBe(
      "b",
    );
    // Non-quota latch never writes quota-pools.yaml or exhaustedPools.
    expect(runtime.exhaustedPools.size).toBe(0);
    expect(fs.existsSync(quotaPoolsPath(runtime.paths))).toBe(false);
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function sameHarnessEffortLatch(): Promise<void> {
  const { repo, goal } = setupFlowRepo({
    limits: {},
    aliases: {
      ...BASE_ALIASES,
      implementer: {
        harness: "a",
        model: "ma",
        effort: "bogus",
        fallbacks: [{ model: "ma", effort: "dim" }],
      },
    },
  });
  try {
    const a = new FakeHarness({ id: "a" });
    const b = new FakeHarness({ id: "b" });
    a.script(effortNotFoundStop, {
      when: (req) => req.effort === "bogus",
      fallback: true,
    });
    a.script(implementHandler("delivered with valid effort"), {
      when: (req) => req.effort === "dim",
      fallback: true,
    });
    approveReview(b);

    const runtime = await makeRuntime(repo, goal, { a, b });
    for (const slug of ["alpha", "beta", "gamma"]) {
      await writeTask(runtime, task(slug, { scope: [`${slug}.txt`] }));
    }

    const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
    expect(result.reason).toBe("boundary");
    expect(a.calls.filter((call) => call.effort === "bogus")).toHaveLength(1);
    expect(a.calls.filter((call) => call.effort === "dim")).toHaveLength(3);
  } finally {
    cleanupFlowRepo(repo);
  }
}

function perLaunchGoalConfig(): string {
  return [
    "aliases:",
    "  architect: { harness: b, model: mb-arch }",
    "  pm: { harness: b, model: mb-pm }",
    "  digest: { harness: b, model: mb-digest }",
    "  implementer:",
    "    harness: a",
    "    model: ma",
    "    effort: deep",
    "    fallbacks:",
    "      - { harness: b, model: mb }",
    "  implementer-b: { harness: b, model: mb-other }",
    "  researcher: { harness: b, model: mb-research }",
    "  reviewer: { harness: b, model: mb-review }",
    "  qa: { harness: b, model: mb-qa }",
    "  steward: { harness: b, model: mb-steward }",
    "  plan-checker: { harness: b, model: mb-check }",
    "  intent: { harness: b, model: mb-intent }",
    "  plan-reviewer: { harness: b, model: mb-plan-review }",
    "  pack-preparer: { harness: b, model: mb-pack-prep }",
    "semaphores: [{ name: overall, max: 1 }]",
    "limits: { iterations: 1, overallSemaphore: overall }",
    "",
  ].join("\n");
}

function scriptFallbackBoundary(
  b: FakeHarness,
  decision: "continue" | "done",
): void {
  approveReview(b);
  b.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "plan ok",
          planCheck: { verdict: "ok", evidence: [] },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => req.model.id === "mb-check", fallback: true },
  );
  b.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: decision, decision }));
      return fakeTurnResult(req);
    },
    { when: (req) => req.model.id === "mb-arch", fallback: true },
  );
  b.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "no tasks" }));
      return fakeTurnResult(req);
    },
    { when: (req) => req.model.id === "mb-pm", fallback: true },
  );
}

function scriptLaunchOneHandlers(
  a: FakeHarness,
  b: FakeHarness,
  goalDir: string,
): void {
  a.script(effortNotFoundStop, { fallback: true });
  b.script(
    (req, ctx) => {
      writePlan(
        goalDir,
        "# Milestone 1\n\n## alpha\nCreate alpha.txt.\n\n## beta\nCreate beta.txt.\n",
      );
      ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  b.script(
    async (req, ctx) => {
      const store = createFolderStore(goalDir, undefined, {});
      await store.writeTask(task("alpha", { scope: ["alpha.txt"] }));
      await store.writeTask(task("beta", { scope: ["beta.txt"] }));
      ctx.writeOutcome(outcome({ summary: "filed alpha and beta" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
  b.script(implementHandler("implemented on fallback"), {
    when: (req) => req.model.id === "mb",
    fallback: true,
  });
  scriptFallbackBoundary(b, "continue");
}

async function latchIsPerLaunchNotPersisted(): Promise<void> {
  const goal = makeGoal({ runYaml: perLaunchGoalConfig() });
  try {
    const a1 = new FakeHarness({ id: "a", probe: { effort: ["deep"] } });
    const b1 = withKernelRoleFallbacks(new FakeHarness({ id: "b" }));
    scriptLaunchOneHandlers(a1, b1, goal.goalDir);
    const launch1 = await runGoal({
      repo: goal.repo.dir,
      goal: "demo",
      iterations: 1,
      harnesses: { a: a1, b: b1 },
      baseGates: false,
      priceSource: testPriceSource(goal.repo.dir),
    });
    expect(launch1.stop).toBe("iteration-limit");
    // Launch 1 tried primary once across alpha and beta.
    expect(a1.calls).toHaveLength(1);
    expect(b1.calls.filter((call) => call.model.id === "mb")).toHaveLength(2);

    // Launch 2 starts fresh: primary is tried again (per-launch latch only).
    const a2 = new FakeHarness({ id: "a", probe: { effort: ["deep"] } });
    const b2 = withKernelRoleFallbacks(new FakeHarness({ id: "b" }));
    const store = createFolderStore(goal.goalDir, undefined, {});
    await store.writeTask(task("gamma", { scope: ["gamma.txt"] }));
    a2.script(implementHandler("primary recovered in new launch"), {
      when: (req) => req.model.id === "ma",
    });
    scriptFallbackBoundary(b2, "done");

    const launch2 = await runGoal({
      repo: goal.repo.dir,
      goal: "demo",
      iterations: 1,
      harnesses: { a: a2, b: b2 },
      baseGates: false,
      priceSource: testPriceSource(goal.repo.dir),
    });
    expect(launch2.stop).toBe("done");
    expect(a2.calls).toHaveLength(1);
    expect(b2.calls.filter((call) => call.model.id === "mb")).toHaveLength(0);
  } finally {
    cleanup(goal);
  }
}

async function quotaDoesNotUsePrimaryFailureLatch(): Promise<void> {
  const { repo, goal } = setupFlowRepo({
    aliases: {
      ...BASE_ALIASES,
      implementer: {
        harness: "a",
        model: "ma",
        subscription: "pool-a",
        fallbacks: [{ harness: "b", model: "mb", subscription: "pool-b" }],
      },
    },
  });
  try {
    const a = new FakeHarness({ id: "a" });
    const b = new FakeHarness({ id: "b" });
    a.scriptResult({ stop: { kind: "infra", cause: "quota" } });
    b.script(implementHandler("fallback on quota"), {
      when: (req) => req.model.id === "mb",
    });
    const runtime = await makeRuntime(repo, goal, { a, b });

    const first = await runAgentTurn(runtime, {
      target: resolveTurn(runtime, "implementer", "implementer"),
      cwd: repo.dir,
      meta: { iteration: 1, slug: "alpha", step: "implement", round: 1 },
      vars: {
        task_path: "/g/tasks/alpha.md",
        report_path: "",
        front_pack: "",
        worktree: repo.dir,
        resume_note: "",
        setup_command: "none",
        gate_commands: "none",
        base_gates: "not recorded",
        findings: "",
      },
      expectation: "any",
    });
    expect(first.outcome?.status).toBe("done");
    expect(runtime.exhaustedPools.has("pool-a")).toBe(true);
    expect(runtime.failedTiers?.size ?? 0).toBe(0);

    // When quota pool cooldown expires, the pool probes primary again in the same launch.
    runtime.exhaustedPools.set("pool-a", { resetAt: Date.now() - 1_000 });
    expect(resolveTurn(runtime, "implementer", "implementer").harness.id).toBe(
      "a",
    );
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("primary failure latch", () => {
  it(
    "makes one primary attempt across N turns and stays on fallback",
    onePrimaryAttemptAcrossNTurns,
    60_000,
  );
  it(
    "latches a failing primary effort separately from its fallback effort",
    sameHarnessEffortLatch,
    60_000,
  );
  it(
    "latches per launch without persisting across launches",
    latchIsPerLaunchNotPersisted,
    60_000,
  );
  it(
    "covers non-quota failures only and leaves quota to pool latches",
    quotaDoesNotUsePrimaryFailureLatch,
    60_000,
  );
});
