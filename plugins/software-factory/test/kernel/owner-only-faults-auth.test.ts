import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { logger } from "../../src/core/logger.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { runGoal } from "../../src/kernel/launch.js";
import { ownerOnlyFault } from "../../src/kernel/owner-only-faults.js";
import {
  PLAN_CHECK_STEP,
  runPlanCheckRound,
} from "../../src/kernel/plan-check.js";
import { noBound } from "../helpers/consult-bound.js";
import { testPriceSource } from "../helpers/price-source.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  type FlowRepoOptions,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { betaPlan, waitingOutage } from "./turn-outage-retry-helpers.js";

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

const PM_FALLBACK_ALIASES: FlowRepoOptions["aliases"] = {
  ...TWO_LEG_ALIASES,
  pm: {
    harness: "fake",
    model: "fake-pm-a",
    fallbacks: [{ model: "fake-pm-b" }],
  },
};

describe("logged-out owner-only faults during dispatch and launch", () => {
  it("continues via fallback when one leg is logged out, and ends the launch at once when every leg is logged out", async () => {
    // First: leg fake-a logged out, fake-b healthy -> completes normally.
    {
      const { repo, goal } = setupFlowRepo({
        aliases: TWO_LEG_ALIASES,
        limits: { infraRetrySeconds: 0.01 },
      });
      const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
      try {
        const harness = new FakeHarness({ id: "fake" });
        harness.script(
          (req, ctx) => {
            if (req.model.id === "fake-a") {
              return fakeTurnResult(req, {
                stop: {
                  kind: "infra",
                  cause: "auth",
                  details: "logged out; please log in again",
                },
              });
            }
            fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "ok\n", "utf8");
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "implemented via fallback",
                changeSummary: "add alpha.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          {
            when: whenTurn({ slug: "alpha", step: "implement" }),
            fallback: true,
          },
        );
        const runtime = await makeRuntime(repo, goal, { fake: harness });
        await writeTask(
          runtime,
          task("alpha", { flow: "just-implement", scope: ["alpha.txt"] }),
        );
        const result = await runDispatch(runtime, {
          ...noBound,
          iteration: 1,
          sleep: async () => {},
        });
        expect(result.reason).toBe("boundary");
        expect(ownerOnlyFault(runtime)).toBeUndefined();
        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
        cleanupFlowRepo(repo);
      }
    }

    // Second: every leg logged out -> ends launch at once, resumable, zero sleeps.
    {
      const { repo, goal } = setupFlowRepo({
        aliases: TWO_LEG_ALIASES,
        limits: { infraRetrySeconds: 0.01 },
      });
      const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
      try {
        const harness = new FakeHarness({ id: "fake" });
        harness.script(
          (req) =>
            fakeTurnResult(req, {
              stop: {
                kind: "infra",
                cause: "auth",
                details: "logged out; please log in again",
              },
            }),
          {
            when: whenTurn({ slug: "alpha", step: "implement" }),
            fallback: true,
          },
        );
        const runtime = await makeRuntime(repo, goal, { fake: harness });
        await writeTask(
          runtime,
          task("alpha", { flow: "just-implement", scope: ["alpha.txt"] }),
        );
        const sleeps: number[] = [];
        const result = await runDispatch(runtime, {
          ...noBound,
          iteration: 1,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        });
        expect(result.reason).toBe("infra");
        expect(result.infraOutage).toBe(false);
        expect(result.cause?.detail).toContain(
          'every leg for alias "implementer" is logged out',
        );
        expect(result.cause?.detail).toContain("Log back in");
        expect(result.cause?.detail).toContain("relaunch to resume");
        expect(sleeps).toEqual([]);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        const records = await runtime.store.listRecords();
        expect(records.some((r) => r.step === "park")).toBe(false);
        const state = derive(
          await runtime.store.listTasks(),
          records,
          runtime.configs.process.flows,
        );
        expect(state.tasks.alpha!.turns).toBe(0);
      } finally {
        errorSpy.mockRestore();
        cleanupFlowRepo(repo);
      }
    }
  });

  it("waits and retries when the first leg is rate-limited and the fallback is logged out", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: TWO_LEG_ALIASES,
      limits: { infraRetrySeconds: 0.01, infraWaitSeconds: 0.01 },
    });
    const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const harness = new FakeHarness({ id: "fake" });
      let implementCalls = 0;
      harness.script(
        (req) => {
          implementCalls++;
          if (req.model.id === "fake-a") {
            return fakeTurnResult(req, {
              stop: {
                kind: "infra",
                cause: "rate",
                details: "429 rate limit exceeded; retry later",
              },
            });
          }
          return fakeTurnResult(req, {
            stop: {
              kind: "infra",
              cause: "auth",
              details: "logged out; please log in again",
            },
          });
        },
        {
          when: whenTurn({ slug: "alpha", step: "implement" }),
          fallback: true,
        },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(
        runtime,
        task("alpha", { flow: "just-implement", scope: ["alpha.txt"] }),
      );
      const sleeps: number[] = [];
      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(result.reason).toBe("infra");
      expect(sleeps.length).toBeGreaterThan(0);
      expect(implementCalls).toBeGreaterThan(2);
      expect(ownerOnlyFault(runtime)).toBeUndefined();
      expect(result.cause?.detail ?? "").not.toContain("every leg");
      expect(errorSpy.mock.calls.flat().join(" ")).not.toContain("every leg");
      const records = await runtime.store.listRecords();
      expect(records.some((r) => r.step === "park")).toBe(false);
    } finally {
      errorSpy.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("waits and retries when the configured first leg is quota-exhausted and the live fallback is logged out", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: TWO_LEG_ALIASES,
      limits: { infraRetrySeconds: 0.01, infraWaitSeconds: 0.01 },
    });
    const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const harness = new FakeHarness({ id: "fake" });
      let implementCalls = 0;
      harness.script(
        (req) => {
          implementCalls++;
          return fakeTurnResult(req, {
            stop: {
              kind: "infra",
              cause: "auth",
              details: "logged out; please log in again",
            },
          });
        },
        {
          when: whenTurn({ slug: "alpha", step: "implement" }),
          fallback: true,
        },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      runtime.exhaustedPools.set("fake+fake-a", {
        resetAt: Date.now() + 60_000,
      });
      await writeTask(
        runtime,
        task("alpha", { flow: "just-implement", scope: ["alpha.txt"] }),
      );
      const sleeps: number[] = [];
      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(result.reason).toBe("infra");
      expect(sleeps.length).toBeGreaterThan(0);
      expect(implementCalls).toBeGreaterThan(1);
      expect(ownerOnlyFault(runtime)).toBeUndefined();
      expect(result.cause?.detail ?? "").not.toContain("every leg");
      expect(errorSpy.mock.calls.flat().join(" ")).not.toContain("every leg");
      const records = await runtime.store.listRecords();
      expect(records.some((r) => r.step === "park")).toBe(false);
    } finally {
      errorSpy.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("runGoal stops immediately on wait-and-retry when every leg is logged out", async () => {
    const { repo, goal } = setupFlowRepo({
      onInfra: "wait-and-retry",
      limits: { iterations: 2, infraRetrySeconds: 60 },
    });
    const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req) =>
          fakeTurnResult(req, {
            stop: {
              kind: "infra",
              cause: "auth",
              details: "not logged in; please sign in again",
            },
          }),
        { when: whenTurn({ step: "front" }), fallback: true },
      );
      const sleeps: number[] = [];
      const result = await runGoal({
        repo: repo.dir,
        goal,
        baseGates: false,
        harnesses: { fake: harness },
        priceSource: testPriceSource(repo.dir),
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(result.stop).toBe("infra");
      expect(result.cause).toContain("logged out");
      expect(result.cause).toContain("Log back in");
      expect(sleeps).toEqual([]);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("ends a plan-check follow-up PM whose every leg is logged out at once with the owner-only message", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: PM_FALLBACK_ALIASES,
      limits: { infraRetrySeconds: 60 },
    });
    const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              planCheck: {
                verdict: "progress",
                evidence: [],
                followUps: [
                  {
                    kind: "amend",
                    slug: "beta",
                    reason: "the brief was too vague to retry",
                  },
                ],
              },
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: PLAN_CHECK_STEP }) },
      );
      harness.script(
        (req) =>
          fakeTurnResult(req, {
            stop: {
              kind: "infra",
              cause: "auth",
              details: "not logged in; please sign in again",
            },
          }),
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await betaPlan(runtime);
      const sleeps = waitingOutage(runtime);
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      const round = await runPlanCheckRound(runtime, {
        iteration: 1,
        round: 1,
        state,
      });
      expect(sleeps).toEqual([]);
      expect(round.infra?.details).toContain(
        'every leg for alias "pm" is logged out',
      );
      expect(round.infra?.details).toContain("Log back in");
      expect(round.infra?.details).toContain("relaunch to resume");
      expect(round.infra?.details).not.toContain("no live tier");
      expect(ownerOnlyFault(runtime)?.kind).toBe("auth-logged-out");
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const records = await runtime.store.listRecords();
      expect(records.filter((r) => r.step === "pm")).toHaveLength(1);
    } finally {
      errorSpy.mockRestore();
      cleanupFlowRepo(repo);
    }
  });
});
