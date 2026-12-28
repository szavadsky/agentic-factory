import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { forwardedConcerns } from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { attemptStewardMerge } from "../../src/kernel/steward/merge.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { noBound } from "../helpers/consult-bound.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { implementerTurn } from "./e2e-helpers.js";
import { task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  landIntegrationChange,
  scriptConflict,
  scriptResolveLeavesConflict,
  stewardAliases,
} from "./merge-conflict-steward-helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  runTaskSteps,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { approver } from "./saga-helpers.js";
import { outcome } from "./test-env.js";

/** Alpha merges clean; beta conflicts with work that landed while it waited. */
function scriptAlphaAndBeta(harness: FakeHarness): void {
  harness.script(implementerTurn("alpha.txt"), {
    when: whenTurn({ slug: "alpha", step: "implement" }),
  });
  harness.script(approver("approved"), {
    when: whenTurn({ slug: "alpha", step: "review" }),
  });
  harness.script(implementerTurn("conflict.txt"), {
    when: whenTurn({ slug: "beta", step: "implement" }),
  });
  harness.script(approver("approved"), {
    when: whenTurn({ slug: "beta", step: "review" }),
  });
}

/** The wave-end steward resolves beta's conflict; gamma waits on beta. */
function scriptStewardAndGamma(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(
        path.join(req.cwd!, "conflict.txt"),
        "steward-resolved\n",
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "steward resolved beta" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "steward" }) },
  );
  harness.script(implementerTurn("gamma.txt"), {
    when: whenTurn({ slug: "gamma", step: "implement" }),
  });
  harness.script(approver("approved"), {
    when: whenTurn({ slug: "gamma", step: "review" }),
  });
}

async function readiesDependentsAfterLandingPart1(repo: TmpRepo, goal: string) {
  const harness = new FakeHarness({ id: "fake" });
  scriptResolveLeavesConflict(harness);
  scriptAlphaAndBeta(harness);
  scriptStewardAndGamma(harness);
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
  const beta = task("beta", { scope: ["conflict.txt"] });
  await writeTask(runtime, beta);

  return { runtime, beta };
}

async function readiesDependentsAfterLandingPart2(
  repo: TmpRepo,
  checkout: string,
  scope: Awaited<ReturnType<typeof readiesDependentsAfterLandingPart1>>,
) {
  const { runtime, beta } = scope;
  await writeTask(
    runtime,
    task("gamma", { deps: ["beta"], scope: ["gamma.txt"] }),
  );
  await ensureTaskWorktree(runtime, beta);
  await runTaskSteps(runtime, beta);
  landIntegrationChange(repo, checkout);
  expect(
    (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
  ).toBe("boundary");

  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.alpha!.status).toBe("merged");
  expect(state.tasks.beta!.status).toBe("merged");
  expect(state.tasks.gamma!.status).toBe("merged");
  expect(repo.git(["show", "factory/demo:conflict.txt"]).stdout.trim()).toBe(
    "steward-resolved",
  );
  const stewardSeq = records.find(
    (r) => r.slug === "beta" && r.step === "steward",
  )!.seq;
  const gammaSeq = records.find(
    (r) => r.slug === "gamma" && r.step === "implement",
  )!.seq;
  expect(gammaSeq).toBeGreaterThan(stewardSeq);
}

function registerStewardPart5(): void {
  it("resolves the parked conflict, then merges", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: stewardAliases });
    const checkout = goalCheckout(repo, goal);
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptConflict(harness);
      scriptResolveLeavesConflict(harness);
      harness.script((req, ctx) => {
        expect(promptWithFolder(req)).toContain("conflict.txt");
        fs.writeFileSync(
          path.join(req.cwd!, "conflict.txt"),
          "steward-resolved\n",
          "utf8",
        );
        ctx.writeOutcome(outcome({ summary: "steward resolved" }));
        return fakeTurnResult(req);
      });

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = task("task", { scope: ["conflict.txt"] });
      await writeTask(runtime, file);
      await ensureTaskWorktree(runtime, file);
      await runTaskSteps(runtime, file);
      landIntegrationChange(repo, checkout);
      expect(
        (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
      ).toBe("boundary");

      const records = await runtime.store.listRecords();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.task!.status).toBe("merged");
      expect(
        repo.git(["show", "factory/demo:conflict.txt"]).stdout.trim(),
      ).toBe("steward-resolved");
      const stewardTurn = records.find(
        (r) => r.slug === "task" && r.step === "steward" && r.actor === "agent",
      )!;
      expect(stewardTurn.session?.compacted).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerStewardPart6(): void {
  it("leaves an architect pointer when the conflict is unresolvable", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: stewardAliases });
    const checkout = goalCheckout(repo, goal);
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptConflict(harness);
      scriptResolveLeavesConflict(harness);
      harness.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "steward could not resolve" }));
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      scriptStallLeave(harness, ["task"], undefined, runtime);
      const file = task("task", { scope: ["conflict.txt"] });
      await writeTask(runtime, file);
      await ensureTaskWorktree(runtime, file);
      await runTaskSteps(runtime, file);
      landIntegrationChange(repo, checkout);
      expect(
        (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
      ).toBe("boundary");

      const records = await runtime.store.listRecords();
      const pointers = forwardedConcerns(records).filter((c) =>
        c.text.startsWith("steward: task unmerged"),
      );
      expect(pointers.length).toBe(1);
      expect(pointers[0]!.text).toContain("factory-task/demo/task");
      expect(pointers[0]!.text).toContain("worktree");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerStewardSessionReuse(): void {
  it("resumes a wave session recorded in the candidate's own worktree", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: stewardAliases });
    const checkout = goalCheckout(repo, goal);
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptConflict(harness);
      let resumed: string | undefined;
      harness.script(
        (req, ctx) => {
          resumed = req.session?.id;
          fs.writeFileSync(
            path.join(req.cwd!, "conflict.txt"),
            "steward-resolved\n",
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: "steward resolved" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "steward" }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = task("task", { scope: ["conflict.txt"] });
      await writeTask(runtime, file);
      const { path: cwd } = await ensureTaskWorktree(runtime, file);
      await runTaskSteps(runtime, file);
      landIntegrationChange(repo, checkout);
      const records = await runtime.store.listRecords();
      const state = derive([file], records, runtime.configs.process.flows);

      const attempt = await attemptStewardMerge(
        runtime,
        file,
        records,
        1,
        state.tasks.task!,
        {
          harness: "fake",
          id: "wave-session",
          cwd,
          model: { id: "fake-steward" },
          lastRequestStartedAt: new Date().toISOString(),
          retentionTier: "short",
          compacted: false,
        },
        { slug: "task", kind: "conflict" },
      );

      expect(attempt.ok).toBe(true);
      expect(resumed).toBe("wave-session");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerStewardPart7(): void {
  it("readies dependents after landing: unmerged work relaunches on the new head", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: stewardAliases,
    });
    const checkout = goalCheckout(repo, goal);
    try {
      const scope1 = await readiesDependentsAfterLandingPart1(repo, goal);
      await readiesDependentsAfterLandingPart2(repo, checkout, scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

/** Scripts the conflict, a red gate on the steward's resolve, and the continuation fix. */
function scriptGatedStewardResolve(
  harness: FakeHarness,
  runtime: KernelRuntime,
): void {
  scriptConflict(harness);
  scriptResolveLeavesConflict(harness);
  harness.script((req, ctx) => {
    fs.writeFileSync(
      path.join(req.cwd!, "conflict.txt"),
      "steward-resolved\n",
      "utf8",
    );
    ctx.writeOutcome(
      outcome({ summary: "steward resolved, gates will judge" }),
    );
    return fakeTurnResult(req);
  });
  scriptStallLeave(harness, ["task"], undefined, runtime);
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "conflict.txt"), "fixed\n", "utf8");
    ctx.writeOutcome(
      outcome({
        summary: "continuation fix",
        changeSummary: "fix conflict",
        ending: { ending: "integrate" },
      }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "approved",
        verdict: "approve",
        changeSummary: "fix conflict",
        ending: { ending: "integrate" },
      }),
    );
    return fakeTurnResult(req);
  });
}

/** The red gate holds the merge and leaves exactly one architect pointer. */
async function expectRedMergeHeldWithPointer(
  runtime: KernelRuntime,
): Promise<void> {
  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  // The resolved merge went red, so the steward held with a pointer.
  expect(state.tasks.task!.status).toBe("parked");
  expect(
    records.some(
      (r) => r.slug === "task" && r.step === "merge-checks" && r.ok === false,
    ),
  ).toBe(true);
  expect(
    forwardedConcerns(records).filter((c) =>
      c.text.startsWith("steward: task unmerged"),
    ).length,
  ).toBe(1);
}

/** The relaunch ports onto the head the steward left and lands. */
async function expectContinuationMergesOnStewardHead(
  runtime: KernelRuntime,
  repo: TmpRepo,
): Promise<void> {
  await writeTask(
    runtime,
    task("task-fix", { base: "task", scope: ["conflict.txt"] }),
  );
  expect(
    (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
  ).toBe("boundary");
  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks["task-fix"]!.status).toBe("merged");
  expect(repo.git(["show", "factory/demo:conflict.txt"]).stdout.trim()).toBe(
    "fixed",
  );
}

function registerStewardPart8(): void {
  it("runs gates on the resolved merge: red holds, a continuation relaunches on the new head", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: stewardAliases,
      gates: [
        { id: "content", command: "! grep -q steward-resolved conflict.txt" },
      ],
    });
    const checkout = goalCheckout(repo, goal);
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      scriptGatedStewardResolve(harness, runtime);
      const file = task("task", { scope: ["conflict.txt"] });
      await writeTask(runtime, file);
      await ensureTaskWorktree(runtime, file);
      await runTaskSteps(runtime, file);
      landIntegrationChange(repo, checkout);
      expect(
        (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
      ).toBe("boundary");

      await expectRedMergeHeldWithPointer(runtime);
      await expectContinuationMergesOnStewardHead(runtime, repo);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

describe("steward", () => {
  registerStewardPart5();

  registerStewardPart6();

  registerStewardSessionReuse();

  registerStewardPart7();

  registerStewardPart8();
});
