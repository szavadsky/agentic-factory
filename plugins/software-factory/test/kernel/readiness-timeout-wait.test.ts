import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runWithFallbacks } from "../../src/harness/fallback.js";
import type { TurnRequest, TurnResult } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { noBound } from "../helpers/consult-bound.js";
import { task } from "./helpers.js";
import {
  DEFAULT_ALIASES,
  cleanupFlowRepo,
  makeRuntime,
  scriptWork,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const READINESS = {
  kind: "infra",
  cause: "timeout",
  details: "omp RPC timeout waiting for ready (60000ms)",
} as const;

const implementerVars = {
  task_path: "/g/tasks/a.md",
  report_path: "",
  front_pack: "",
  worktree: "/wt/a",
  resume_note: "",
  setup_command: "none",
  gate_commands: "none",
  baseline_checks: "none",
  findings: "",
};

/** A fake harness that runs each leg through the real retry loop, recording pauses. */
class RetryingFakeHarness extends FakeHarness {
  readonly sleeps: number[] = [];

  override async turn(req: TurnRequest): Promise<TurnResult> {
    const { outcome, attempts } = await runWithFallbacks({
      primary: req.model,
      retry: { retries: 2, baseDelayMs: 1_000, maxDelayMs: 8_000 },
      sleep: async (ms) => {
        this.sleeps.push(ms);
      },
      run: async (model) => {
        const result = await super.turn({ ...req, model });
        return { stop: result.stop, usage: result.usage, value: result };
      },
    });
    return { ...outcome.value, stop: outcome.stop, attempts };
  }
}

describe("readiness timeout retry", () => {
  it("retries a task step on the same leg with growing pauses, then the next leg", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: {
        ...DEFAULT_ALIASES,
        implementer: {
          harness: "fake",
          model: "fake-impl-a",
          fallbacks: [{ model: "fake-impl-b" }],
        },
      },
    });
    try {
      const harness = new RetryingFakeHarness({ id: "fake" });
      harness.script((req) => fakeTurnResult(req, { stop: READINESS }), {
        when: (req) => req.model.id === "fake-impl-a",
        fallback: true,
      });
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n");
          ctx.writeOutcome(
            outcome({
              summary: "implemented alpha",
              changeSummary: "add alpha.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        {
          when: (req) => req.model.id === "fake-impl-b",
          fallback: true,
        },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: repo.dir,
        meta: { iteration: 1, slug: "alpha", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });

      expect(result.outcome?.status).toBe("done");
      expect(harness.calls.map((call) => call.model.id)).toEqual([
        "fake-impl-a",
        "fake-impl-a",
        "fake-impl-a",
        "fake-impl-b",
      ]);
      expect(harness.sleeps).toEqual([1_000, 2_000]);
      const stops =
        result.record.attempts?.map((attempt) => attempt.stop) ?? [];
      expect(stops.slice(0, 3)).toEqual([READINESS, READINESS, READINESS]);
      expect(stops.at(-1)).toEqual({ kind: "done" });
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("retries a failed task step by default while other ready tasks dispatch, charging no turn", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      let betaRan = false;
      harness.script((req) => fakeTurnResult(req, { stop: READINESS }), {
        when: whenTurn({ slug: "alpha", step: "implement" }),
      });
      harness.script(
        (req, ctx) => {
          betaRan = true;
          fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n");
          ctx.writeOutcome(
            outcome({
              summary: "implemented beta",
              changeSummary: "add beta.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "beta", step: "implement" }) },
      );
      scriptWork(harness);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));

      const sleeps: number[] = [];
      let betaBeforeWait = false;
      await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        sleep: async (ms) => {
          sleeps.push(ms);
          if (sleeps.length === 1) betaBeforeWait = betaRan;
        },
      });

      expect(sleeps[0]).toBe(1_000);
      expect(betaBeforeWait).toBe(true);
      const records = await runtime.store.listRecords();
      const alphaImpl = records.filter(
        (r) => r.slug === "alpha" && r.step === "implement",
      );
      expect(alphaImpl).toHaveLength(2);
      expect(alphaImpl[0]?.stop).toEqual(READINESS);
      expect(alphaImpl[0]?.outcome).toBeUndefined();
      expect(alphaImpl[1]?.stop).toEqual({ kind: "done" });
      expect(alphaImpl[1]?.outcome?.status).toBe("done");

      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      const productive = records.filter(
        (r) => r.slug === "alpha" && r.actor === "agent" && r.outcome,
      ).length;
      expect(state.tasks.alpha!.turns).toBe(productive);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("retries a persistently failing task with growing pauses until the wait limit", async () => {
    const { repo, goal } = setupFlowRepo({
      limits: { infraWaitSeconds: 7 },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req) => fakeTurnResult(req, { stop: READINESS }), {
        when: whenTurn({ slug: "alpha", step: "implement" }),
        fallback: true,
      });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));

      const sleeps: number[] = [];
      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });

      expect(sleeps).toEqual([1_000, 2_000, 4_000]);
      expect(result.reason).toBe("infra");
      expect(result.cause?.detail ?? "").toContain(
        "launch infra-wait limit 7s reached",
      );
      expect(
        harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === "implement",
        ),
      ).toHaveLength(3);
      const records = await runtime.store.listRecords();
      expect(
        records.filter((r) => r.slug === "alpha" && r.step === "implement"),
      ).toHaveLength(3);
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.alpha!.turns).toBe(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
