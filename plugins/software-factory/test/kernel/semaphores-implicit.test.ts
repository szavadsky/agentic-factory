import { describe, expect, it } from "bun:test";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import {
  implicitSubscriptionSemaphores,
  mergeSemaphoreDeclarations,
  semaphoresFor,
  turnSemaphoreNames,
} from "../../src/kernel/semaphores.js";
import { noBound } from "../helpers/consult-bound.js";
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

describe("implicit subscription semaphores", () => {
  it("runs a free fallback tier when an undeclared subscription's implicit semaphore is taken", async () => {
    const { repo, goal } = setupFlowRepo({
      semaphores: [],
      process: oneStepFlow([]),
      aliases: {
        researcher: {
          harness: "fake",
          model: "fake-research",
          subscription: "pool",
          fallbacks: [
            {
              harness: "fake-b",
              model: "fake-research-b",
              subscription: "pool-b",
            },
          ],
        },
      },
      gates: [],
    });
    try {
      const primary = new FakeHarness({ id: "fake" });
      const fallback = new FakeHarness({ id: "fake-b" });
      const runtime = await makeRuntime(repo, goal, {
        fake: primary,
        "fake-b": fallback,
      });
      const semaphores = semaphoresFor(runtime.configs);
      // Neither subscription is declared, so the alias and the fallback
      // tier each contribute an implicit max-1 semaphore.
      expect(semaphores.limit("pool")).toBe(1);
      expect(semaphores.limit("pool-b")).toBe(1);
      expect(
        turnSemaphoreNames(runtime.configs, [], {
          harness: { id: "fake" },
          subscription: "pool",
        }),
      ).toContain("pool");
      const holdPool = semaphores.tryAcquire(["pool"]);
      expect(holdPool).toBeDefined();
      try {
        fallback.script((req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "fallback served" }));
          return fakeTurnResult(req);
        });
        await writeTask(runtime, task("probe", { type: "fact-finder" }));

        await runDispatch(runtime, { ...noBound, iteration: 1 });

        expect(primary.calls).toHaveLength(0);
        expect(fallback.calls).toHaveLength(1);
        expect(semaphores.held("pool-b")).toBe(0);
      } finally {
        holdPool?.();
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("lets an explicit declaration override the implicit max-1 subscription semaphore", async () => {
    const { repo, goal } = setupFlowRepo({
      semaphores: [{ name: "pool", max: 3 }],
      subscriptions: { researcher: "pool" },
      process: oneStepFlow([]),
      gates: [],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const semaphores = semaphoresFor(runtime.configs);
      expect(semaphores.limit("pool")).toBe(3);
      expect(
        mergeSemaphoreDeclarations(runtime.configs).declarations.filter(
          (declaration) => declaration.name === "pool",
        ),
      ).toEqual([{ name: "pool", max: 3 }]);
      expect(
        implicitSubscriptionSemaphores(runtime.configs).map(
          (declaration) => declaration.name,
        ),
      ).not.toContain("pool");
      const held: number[] = [];
      harness.script(
        (req, ctx) => {
          held.push(semaphores.held("pool"));
          ctx.writeOutcome(
            outcome({ ending: { ending: "integrate" }, summary: "fact found" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }) },
      );
      // Max 3 admits a turn while one count is held; max 1 would block it.
      const one = semaphores.tryAcquire(["pool"]);
      expect(one).toBeDefined();
      try {
        await writeTask(runtime, task("probe", { type: "fact-finder" }));

        await runDispatch(runtime, { ...noBound, iteration: 1 });

        expect(harness.calls).toHaveLength(1);
        expect(held).toEqual([2]);
      } finally {
        one?.();
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
