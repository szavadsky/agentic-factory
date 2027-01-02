import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { packageRoot } from "../../src/core/package-root.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { cause, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  landIntegrationChange,
  scriptConflict,
  scriptResolveLeavesConflict,
  stewardAliases,
} from "./merge-conflict-steward-helpers.js";
import {
  cleanupProbe,
  gateLines,
  makeGateProbe,
} from "./multirepo-landing-helpers.js";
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
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

function registerMergeConflictsPart1(): void {
  it("defers a steward leg that stops on infra and names it at the stop", async () => {
    const { repo, goal } = setupFlowRepo({ onInfra: "stop" });
    const checkout = goalCheckout(repo, goal);
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptConflict(harness);
      scriptResolveLeavesConflict(harness);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        harness.script((req) =>
          fakeTurnResult(req, {
            stop: {
              kind: "infra",
              cause: "auth",
              details:
                "provider.no-route Model unavailable: local-host/missing-free",
            },
          }),
        );
      }
      // The dead leg leaves the conflict parked, so the wave-end stall PM
      // still decides it before the launch reports the fault.
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      scriptStallLeave(harness, ["task"], undefined, runtime);
      const file = task("task", { scope: ["conflict.txt"] });
      await writeTask(runtime, file);
      await ensureTaskWorktree(runtime, file);
      await runTaskSteps(runtime, file);
      landIntegrationChange(repo, checkout);
      const result = await runDispatch(runtime, { iteration: 1 });
      expect(result.reason).toBe("infra");
      // The dead candidate is named: the launch stops for its slug, not for a
      // bare cause that outlived the wave.
      expect(result.cause).toEqual({
        kind: "boundary",
        detail:
          "task: auth: provider.no-route Model unavailable: local-host/missing-free",
      });
      // Only implement and QA have a possible later turn.
      expect(harness.compactions).toHaveLength(2);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerMergeConflictsPart2(): void {
  it("does not compact a steward turn that ends in a refusal", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: {
        architect: { harness: "fake", model: "fake-architect" },
        pm: { harness: "fake", model: "fake-pm" },
        implementer: { harness: "fake", model: "fake-impl" },
        reviewer: { harness: "fake", model: "fake-review" },
        steward: { harness: "fake", model: "fake-steward" },
        "tech-lead": { harness: "fake", model: "fake-check" },
        intent: { harness: "fake", model: "fake-intent" },
        "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
        "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
      },
    });
    const checkout = goalCheckout(repo, goal);
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptConflict(harness);
      scriptResolveLeavesConflict(harness);
      harness.script((req) =>
        fakeTurnResult(req, {
          stop: { kind: "refusal", details: "content policy" },
        }),
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      scriptStallLeave(harness, ["task"], undefined, runtime);
      const file = task("task", { scope: ["conflict.txt"] });
      await writeTask(runtime, file);
      await ensureTaskWorktree(runtime, file);
      await runTaskSteps(runtime, file);
      landIntegrationChange(repo, checkout);
      expect((await runDispatch(runtime, { iteration: 1 })).reason).toBe(
        "boundary",
      );
      // Only implement and QA have a possible later turn.
      expect(harness.compactions).toHaveLength(2);
      const records = await runtime.store.listRecords();
      expect(
        records.some((r) => r.step === "steward" && r.slug === "task"),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerMergeConflictsPart3(): void {
  it("parks with the conflict and hands the branch to the steward", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: {
        architect: { harness: "fake", model: "fake-architect" },
        pm: { harness: "fake", model: "fake-pm" },
        implementer: { harness: "fake", model: "fake-impl" },
        reviewer: { harness: "fake", model: "fake-review" },
        steward: { harness: "fake", model: "fake-steward" },
        "tech-lead": { harness: "fake", model: "fake-check" },
        intent: { harness: "fake", model: "fake-intent" },
        "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
        "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
      },
    });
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
      const result = await runDispatch(runtime, { iteration: 1 });
      expect(result.reason).toBe("boundary");

      const records = await runtime.store.listRecords();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.task!.status).toBe("parked");
      expect(state.tasks.task!.cause?.kind === "conflict").toBe(true);
      expect(
        records.filter(
          (r) => r.slug === "task" && r.step === "merge" && r.ok === true,
        ).length,
      ).toBe(0);
      expect(
        repo.git(["show", "factory/demo:conflict.txt"]).stdout.trim(),
      ).toBe("integration");
      expect(
        records.some((r) => r.step === "steward" && r.slug === "task"),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerStewardPart1(): void {
  it("skips (and records) when the wave merges clean and green", async () => {
    await runDispatchScenario({
      repo: { aliases: stewardAliases },
      tasks: [task("task", { scope: ["clean.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "clean.txt"), "task\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "clean task",
              changeSummary: "add clean.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "approved",
              verdict: "approve",
              changeSummary: "add clean.txt",
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: ({ dispatch, records, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("merged");
        const skip = records.find((r) => r.step === "steward" && !r.slug);
        expect(skip?.ok).toBe(true);
        expect(skip?.cause).toEqual(cause("skipped: no conflicts"));
        expect(records.some((r) => r.step === "steward" && r.slug)).toBe(false);
      },
    });
  });
}

async function scriptInFlowResolve(
  harness: FakeHarness,
  resolvedContent: string,
  capture: { prompt: string },
): Promise<void> {
  scriptConflict(harness);
  harness.script(
    (req, ctx) => {
      capture.prompt = promptWithFolder(req);
      fs.writeFileSync(
        path.join(req.cwd!, "conflict.txt"),
        resolvedContent,
        "utf8",
      );
      ctx.writeOutcome(
        outcome({
          summary: "resolved the conflict",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "resolve" }) },
  );
}

async function conflictFlowRuntime(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
  harness: FakeHarness,
) {
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const file = task("task", { scope: ["conflict.txt"] });
  await writeTask(runtime, file);
  await ensureTaskWorktree(runtime, file);
  await runTaskSteps(runtime, file, ["implement", "review"]);
  return runtime;
}

/**
 * The prompt's validate command names the package path, which can contain
 * `slow-suite`, so redact the package root before asserting absence.
 */
function expectSlowGateAbsentFromPrompt(
  prompt: string,
  gate: { id: string; command: string; describe: string },
): void {
  const withoutPackagePath = prompt.replaceAll(packageRoot, "<package-root>");
  expect(withoutPackagePath).not.toContain(gate.id);
  expect(withoutPackagePath).not.toContain(gate.command);
  expect(withoutPackagePath).not.toContain(gate.describe);
}

function registerResolveSlowGate(): void {
  it("keeps the slow suite out of the in-flow resolve while fast gates still guard publication", async () => {
    const slow = makeGateProbe("factory-resolve-slow-");
    const slowGate = {
      id: "slow-suite",
      command: `echo run >> ${shellQuote(slow.count)}; exit 1`,
      tier: "slow" as const,
      describe: "slow end-to-end suite",
    };
    const { repo, goal } = setupFlowRepo({
      aliases: stewardAliases,
      gates: [
        { id: "content", command: "! grep -q broken conflict.txt" },
        slowGate,
      ],
    });
    const checkout = goalCheckout(repo, goal);
    try {
      const harness = new FakeHarness({ id: "fake" });
      const capture = { prompt: "" };
      await scriptInFlowResolve(harness, "resolved\n", capture);
      const runtime = await conflictFlowRuntime(repo, goal, harness);
      landIntegrationChange(repo, checkout);
      expect((await runDispatch(runtime, { iteration: 1 })).reason).toBe(
        "boundary",
      );

      expect(capture.prompt).toContain("task-local");
      expect(capture.prompt).toContain("conflict.txt");
      expectSlowGateAbsentFromPrompt(capture.prompt, slowGate);
      expect(gateLines(slow)).toEqual([]);

      const records = await runtime.store.listRecords();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.task!.status).toBe("merged");
      const resolveTurn = records.find(
        (r) => r.slug === "task" && r.step === "resolve" && r.actor === "agent",
      )!;
      expect(resolveTurn).toBeDefined();
      const checked = records.find(
        (r) =>
          r.slug === "task" &&
          r.step === "checks" &&
          r.seq > resolveTurn.seq &&
          r.ok === true,
      );
      expect(checked?.checks?.map((check) => check.name)).toEqual(["content"]);
      const merge = records.find(
        (r) => r.slug === "task" && r.step === "merge" && r.ok === true,
      )!;
      expect(merge.checks?.map((check) => check.name)).toEqual(["content"]);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(slow);
    }
  });

  it("parks a resolve whose fast gate stays red without merging or running the slow suite", async () => {
    const slow = makeGateProbe("factory-resolve-slow-red-");
    const slowGate = {
      id: "slow-suite",
      command: `echo run >> ${shellQuote(slow.count)}; exit 1`,
      tier: "slow" as const,
      describe: "slow end-to-end suite",
    };
    const { repo, goal } = setupFlowRepo({
      aliases: stewardAliases,
      gates: [
        { id: "content", command: "! grep -q broken conflict.txt" },
        slowGate,
      ],
    });
    const checkout = goalCheckout(repo, goal);
    try {
      const harness = new FakeHarness({ id: "fake" });
      const capture = { prompt: "" };
      await scriptInFlowResolve(harness, "broken\n", capture);
      scriptStallLeave(harness, ["task"]);
      const runtime = await conflictFlowRuntime(repo, goal, harness);
      landIntegrationChange(repo, checkout);
      expect((await runDispatch(runtime, { iteration: 1 })).reason).toBe(
        "boundary",
      );

      expectSlowGateAbsentFromPrompt(capture.prompt, slowGate);
      expect(gateLines(slow)).toEqual([]);

      const records = await runtime.store.listRecords();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.task!.status).toBe("parked");
      expect(state.tasks.task!.cause).toEqual(cause("gates: content"));
      expect(
        records.some(
          (r) => r.slug === "task" && r.step === "merge" && r.ok === true,
        ),
      ).toBe(false);
      const resolveTurn = records.find(
        (r) => r.slug === "task" && r.step === "resolve" && r.actor === "agent",
      )!;
      expect(resolveTurn).toBeDefined();
      const red = records.find(
        (r) =>
          r.slug === "task" &&
          r.step === "checks" &&
          r.seq > resolveTurn.seq &&
          r.ok === false,
      )!;
      expect(red.checks?.map((check) => check.name)).toEqual(["content"]);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(slow);
    }
  });
}

function registerLegacyResolveOverride(): void {
  it("normalizes a legacy steward resolve override and dispatches the task-local prompt", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: stewardAliases,
      process: {
        flows: {
          "implement-review": {
            steps: [
              {
                id: "implement",
                prompt: "implementer",
                alias: "implementer",
                schema: "implement",
              },
              {
                id: "review",
                prompt: "reviewer",
                alias: "reviewer",
                review: true,
                changeRequests: 2,
                deliverable: "verdict",
              },
              {
                id: "resolve",
                prompt: "steward",
                role: "steward",
                alias: "steward",
              },
            ],
          },
        },
      },
    });
    const checkout = goalCheckout(repo, goal);
    try {
      const harness = new FakeHarness({ id: "fake" });
      const capture = { prompt: "" };
      await scriptInFlowResolve(harness, "resolved\n", capture);
      const runtime = await conflictFlowRuntime(repo, goal, harness);
      expect(
        runtime.configs.process.flows["implement-review"]?.on?.conflict,
      ).toMatchObject({
        prompt: "resolve",
        role: "steward",
        alias: "steward",
      });
      expect(runtime.configs.process.boundary.steward?.prompt).toBe("steward");
      landIntegrationChange(repo, checkout);
      expect((await runDispatch(runtime, { iteration: 1 })).reason).toBe(
        "boundary",
      );
      expect(capture.prompt).toContain("conflict.txt");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

describe("merge conflicts", () => {
  registerMergeConflictsPart1();

  registerMergeConflictsPart2();

  registerMergeConflictsPart3();

  registerResolveSlowGate();

  registerLegacyResolveOverride();
});

describe("steward", () => {
  registerStewardPart1();
});
