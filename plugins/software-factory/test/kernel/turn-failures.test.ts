import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { TurnResult } from "../../src/harness/types.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { infraPath } from "../../src/kernel/infra.js";
import { ensureTaskWorktree, treeSha } from "../../src/kernel/worktree.js";
import { noBound } from "../helpers/consult-bound.js";
import { causeText, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";
import {
  recordsThrowingTaskAsInfraCrashPart1,
  recordsThrowingTaskAsInfraCrashPart2,
} from "./turn-failures-helpers.js";

describe("turn failures — outcome, crash and wall-clock handling", () => {
  registerTurnFailuresOutcomeCrashAndWallClockHandlingPart1();
  registerTurnFailuresOutcomeCrashAndWallClockHandlingPart2();
  registerTurnFailuresOutcomeCrashAndWallClockHandlingPart3();
  registerTurnFailuresOutcomeCrashAndWallClockHandlingPart4();
  registerTurnFailuresOutcomeCrashAndWallClockHandlingPart5();
  registerTurnFailuresOutcomeCrashAndWallClockHandlingPart6();
  registerTurnFailuresOutcomeCrashAndWallClockHandlingPart7();
  registerTurnFailuresOutcomeCrashAndWallClockHandlingPart8();
  registerTurnFailuresOutcomeCrashAndWallClockHandlingPart9();
});

async function deliversKeptOutcomeOnInfraStop(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "a.txt"), "a\n", "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "a implemented",
        changeSummary: "add a.txt",
      }),
    );
    return fakeTurnResult(req, {
      stop: { kind: "infra", cause: "timeout", details: "idle 30m" },
    });
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "a approved",
        verdict: "approve",
        changeSummary: "add a.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await writeTask(runtime, task("a", { scope: ["a.txt"] }));

  const first = await runDispatch(runtime, { ...noBound, iteration: 1 });
  expect(first.reason).toBe("infra");
  // The infra stop refuses further actions for the faulted task in this
  // launch; the outcome itself is kept.
  expect(harness.calls).toHaveLength(1);
  const records = await runtime.store.listRecords();
  const implement = records.find(
    (r) => r.slug === "a" && r.step === "implement" && r.actor === "agent",
  );
  expect(implement?.outcome?.summary).toBe("a implemented");
  expect(implement?.stop?.kind).toBe("infra");
  const checks = records.find((r) => r.slug === "a" && r.step === "checks");
  expect(checks?.ok).toBe(true);
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.a!.phase).toBe("qa");
  return { runtime, records };
}

async function advancesOnKeptOutcomeAfterRelaunch(
  runtime: Awaited<
    ReturnType<typeof deliversKeptOutcomeOnInfraStop>
  >["runtime"],
) {
  // A relaunch advances on the kept outcome instead of redispatching implement.
  const second = await runDispatch(runtime, { ...noBound, iteration: 2 });
  expect(second.reason).toBe("boundary");
  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.a!.status).toBe("merged");
  expect(
    records.filter(
      (r) => r.slug === "a" && r.step === "implement" && r.actor === "agent",
    ),
  ).toHaveLength(1);
}

function registerTurnFailuresOutcomeCrashAndWallClockHandlingPart1(): void {
  it("keeps a valid outcome delivered on an infra stop and advances on the relaunch", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const { runtime } = await deliversKeptOutcomeOnInfraStop(repo, goal);
      await advancesOnKeptOutcomeAfterRelaunch(runtime);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerTurnFailuresOutcomeCrashAndWallClockHandlingPart2(): void {
  it("keeps a valid outcome delivered on a cancelled stop", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "a.txt"), "a\n", "utf8");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "a implemented",
            changeSummary: "add a.txt",
          }),
        );
        return fakeTurnResult(req, { stop: { kind: "cancelled" } });
      });
      harness.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "a approved",
            verdict: "approve",
            changeSummary: "add a.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("a", { scope: ["a.txt"] }));

      const first = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(first.reason).toBe("cancelled");
      expect(harness.calls).toHaveLength(1);
      let records = await runtime.store.listRecords();
      const implement = records.find(
        (r) => r.slug === "a" && r.step === "implement" && r.actor === "agent",
      );
      expect(implement?.outcome?.summary).toBe("a implemented");
      expect(implement?.stop?.kind).toBe("cancelled");
      let state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.a!.phase).toBe("qa");

      const second = await runDispatch(runtime, { ...noBound, iteration: 2 });
      records = await runtime.store.listRecords();
      state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.a!.status).toBe("merged");
      expect(second.reason).toBe("boundary");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerTurnFailuresOutcomeCrashAndWallClockHandlingPart3(): void {
  it("does not stamp a real red gate infra for printing an install-looking error", async () => {
    await runDispatchScenario({
      repo: {
        gates: [{ id: "unit", command: "echo 'Cannot find module x'; exit 1" }],
      },
      tasks: [task("a", { scope: ["a.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "a.txt"), "a\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "a implemented",
              changeSummary: "add a.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          // The retry commits nothing: the red stays the task's own.
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "nothing to fix",
              changeSummary: "no change",
            }),
          );
          return fakeTurnResult(req);
        });
        scriptStallLeave(harness, ["a"]);
      },
      assert: ({ records, state }) => {
        const checks = records.find(
          (r) => r.slug === "a" && r.step === "checks",
        );
        expect(checks?.ok).toBe(false);
        expect(checks?.checks?.[0]?.summary).toBe("exit 1");
        expect(
          (checks?.checks?.[0]?.details as { kind?: unknown } | undefined)
            ?.kind,
        ).not.toBe("infra");
        expect(causeText(state.tasks.a!.cause)).not.toContain("infra: gate");
        expect(state.tasks.a!.status).not.toBe("merged");
      },
    });
  });
}

function registerTurnFailuresOutcomeCrashAndWallClockHandlingPart4(): void {
  it("routes an unstartable gate through the infra verdict instead of empty-diff or gate-could-not-start park", async () => {
    await runDispatchScenario({
      repo: {
        gates: [
          { id: "typecheck", command: "factory-missing-command-xyz-123" },
        ],
      },
      tasks: [task("a", { scope: ["a.txt"] })],
      script: (harness, { goalDir }) => {
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(path.join(req.cwd!, "a.txt"), "a\n", "utf8");
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "a implemented",
                changeSummary: "add a.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "implement" }) },
        );
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(
              infraPath(goalDir),
              "gates: []\nincident:\n  verdict: infra\n  handling: stop\n",
              "utf8",
            );
            ctx.writeOutcome(outcome({ summary: "unstartable gate is infra" }));
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "infra" }) },
        );
      },
      assert: ({ harness, dispatch, records, state }) => {
        expect(dispatch.reason).toBe("infra");
        expect(harness.calls).toHaveLength(2);
        expect(fakeTurnIdentity(harness.calls[1]!).step).toBe("infra");
        const checks = records.find(
          (r) => r.slug === "a" && r.step === "checks",
        );
        expect(checks?.ok).toBe(false);
        expect(checks?.checks?.[0]?.summary).toBe("exit 127");
        expect(checks?.checks?.[0]?.details).toMatchObject({ kind: "infra" });
        expect(state.tasks.a!.status).not.toBe("parked");
        expect(causeText(state.tasks.a!.cause)).not.toContain("empty-diff");
        expect(
          records.filter((r) => r.slug === "a" && r.step === "park"),
        ).toHaveLength(0);
      },
    });
  });
}

function registerTurnFailuresOutcomeCrashAndWallClockHandlingPart5(): void {
  it("records a throwing task as an infra crash and the sibling continues", async () => {
    const { repo, goal } = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    try {
      const scope1 = await recordsThrowingTaskAsInfraCrashPart1(repo, goal);
      await recordsThrowingTaskAsInfraCrashPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerTurnFailuresOutcomeCrashAndWallClockHandlingPart6(): void {
  it("records a non-Error throw with its crash cause instead of 'crash: undefined'", async () => {
    await runDispatchScenario({
      tasks: [task("a", { scope: ["a.txt"] })],
      script: (harness) => {
        harness.script((): TurnResult => {
          // A throw that is not an Error must still produce a cause, never "crash: undefined".
          throw "simulated non-error failure";
        });
      },
      assert: ({ dispatch, records }) => {
        expect(dispatch.reason).toBe("infra");
        expect(causeText(dispatch.cause)).toContain(
          "crash: simulated non-error failure",
        );
        const crash = records.find(
          (r) =>
            r.slug === "a" && r.step === "implement" && r.actor === "script",
        );
        expect(crash?.cause).toEqual({
          kind: "error",
          detail: "crash: simulated non-error failure",
        });
        expect(crash?.stop).toEqual({
          kind: "infra",
          cause: "crash",
          details: "simulated non-error failure",
        });
      },
    });
  });
}

function registerTurnFailuresOutcomeCrashAndWallClockHandlingPart7(): void {
  it("stops a turn at the turn wall bound set by limits.turnMinutes", async () => {
    // 0.0005 minute = 30ms; the handler returns past the bound, so only the bound ends the turn.
    await runDispatchScenario({
      repo: { limits: { turnMinutes: 0.0005 } },
      tasks: [task("a", { scope: ["a.txt"] })],
      script: (harness) => {
        harness.script(async (req) => {
          await new Promise((resolve) => setTimeout(resolve, 200));
          return fakeTurnResult(req);
        });
      },
      assert: ({ runtime, dispatch, records, state }) => {
        expect(runtime.limits.turnMinutes).toBe(0.0005);
        expect(dispatch.reason).toBe("infra");
        const turn = records.find((r) => r.slug === "a" && r.actor === "agent");
        expect(turn?.stop?.kind).toBe("infra");
        if (turn?.stop?.kind === "infra") {
          expect(turn.stop.cause).toBe("timeout");
          expect(turn.stop.details).toContain("abort timeout");
        }
        expect(state.tasks.a!.turns).toBe(1);
      },
    });
  });
}

function registerTurnFailuresOutcomeCrashAndWallClockHandlingPart8(): void {
  it.skipIf(process.platform === "win32")(
    "times out after the bound and commits the orphan's pre-bound writes",
    async () => {
      // 30ms bound; the orphan writes before it, sleeps past it, and the
      // abort ends it before its late write.
      const { repo, goal } = setupFlowRepo({
        limits: { turnMinutes: 0.0005 },
      });
      try {
        const harness = new FakeHarness({ id: "fake" });
        harness.script(async (req) => {
          fs.writeFileSync(
            path.join(req.cwd, "orphan.txt"),
            "before\n",
            "utf8",
          );
          await new Promise((resolve) => setTimeout(resolve, 150));
          // The fake ends on abort like a signalled harness child, so a
          // script past the bound writes nothing late.
          if (req.signal?.aborted) return fakeTurnResult(req);
          fs.writeFileSync(
            path.join(req.cwd, "orphan.txt"),
            "before\nlate\n",
            "utf8",
          );
          fs.writeFileSync(path.join(req.cwd, "late.txt"), "late\n", "utf8");
          return fakeTurnResult(req);
        });
        const runtime = await makeRuntime(repo, goal, { fake: harness });
        const taskFile = task("a", { scope: ["a.txt"] });
        await writeTask(runtime, taskFile);
        const wtPath = (await ensureTaskWorktree(runtime, taskFile)).path;
        const startTree = await treeSha(wtPath);

        const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
        expect(result.reason).toBe("infra");
        const records = await runtime.store.listRecords();
        const turn = records.find((r) => r.slug === "a" && r.actor === "agent");
        expect(turn?.stop?.kind).toBe("infra");
        if (turn?.stop?.kind === "infra") {
          expect(turn.stop.cause).toBe("timeout");
        }
        expect(turn?.commit).toBeDefined();
        expect(turn?.tree).toBeDefined();
        const commit = turn?.commit;
        // The task branch moved to the turn's commit.
        expect(
          repo.git(["rev-parse", "factory-task/demo/a"]).stdout.trim(),
        ).toBe(commit!);
        expect(
          repo
            .git(["show", `${commit}:orphan.txt`], { cwd: wtPath })
            .stdout.trim(),
        ).toBe("before");
        expect(await treeSha(wtPath)).not.toBe(startTree);
        expect(fs.existsSync(path.join(wtPath, "orphan.txt"))).toBe(true);
        expect(fs.existsSync(path.join(wtPath, "late.txt"))).toBe(false);
        expect(
          repo.git(["status", "--porcelain"], { cwd: wtPath }).stdout,
        ).toBe("");
      } finally {
        cleanupFlowRepo(repo);
      }
    },
  );
}

function registerTurnFailuresOutcomeCrashAndWallClockHandlingPart9(): void {
  it("keeps a valid outcome written before the bound on a timed-out turn", async () => {
    const { repo, goal } = setupFlowRepo({
      limits: { turnMinutes: 0.0005 },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(async (req, ctx) => {
        ctx.writeOutcome(
          outcome({ ending: { ending: "integrate" }, summary: "early" }),
        );
        fs.writeFileSync(path.join(req.cwd, "orphan.txt"), "before\n", "utf8");
        await new Promise((resolve) => setTimeout(resolve, 150));
        // The fake ends on abort like a signalled harness child, so a
        // script past the bound writes nothing late.
        if (req.signal?.aborted) return fakeTurnResult(req);
        fs.writeFileSync(
          path.join(req.cwd, "orphan.txt"),
          "before\nlate\n",
          "utf8",
        );
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const taskFile = task("a", { scope: ["a.txt"] });
      await writeTask(runtime, taskFile);
      const wtPath = (await ensureTaskWorktree(runtime, taskFile)).path;
      const startTree = await treeSha(wtPath);

      await runDispatch(runtime, { ...noBound, iteration: 1 });
      const records = await runtime.store.listRecords();
      const turn = records.find((r) => r.slug === "a" && r.actor === "agent");
      expect(turn?.stop?.kind).toBe("infra");
      if (turn?.stop?.kind === "infra") {
        expect(turn.stop.cause).toBe("timeout");
      }
      expect(turn?.outcome?.ending).toEqual({ ending: "integrate" });
      expect(turn?.outcome?.summary).toBe("early");
      expect(turn?.commit).toBeDefined();
      const commit = turn?.commit;
      expect(await treeSha(wtPath)).not.toBe(startTree);
      expect(fs.existsSync(path.join(wtPath, "orphan.txt"))).toBe(true);
      expect(
        repo
          .git(["show", `${commit}:orphan.txt`], { cwd: wtPath })
          .stdout.trim(),
      ).toBe("before");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}
