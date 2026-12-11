import { describe, expect, it } from "bun:test";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { DEFAULT_INFRA_RETRY_MS } from "../../src/kernel/launch-bounds.js";
import { noBound } from "../helpers/consult-bound.js";
import {
  handleStandardTaskStep,
  seedConcernRaise,
  setDevPipeline,
  writePipelineScript,
} from "./dev-cicd-dispatch-helpers.js";
import { causeText, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptWork,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";

/** Records one sleep per wait; trips when a wait-and-retry loop escapes its bound. */
function sleepRecorder(cap: number) {
  const sleeps: number[] = [];
  const sleep = async (ms: number): Promise<void> => {
    sleeps.push(ms);
    if (sleeps.length > cap) throw new Error("unbounded wait-and-retry");
  };
  return { sleeps, sleep };
}

describe("outage wait-and-retry", () => {
  it("waits out auth faults and retries the step", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      for (let i = 0; i < 3; i += 1) {
        harness.scriptResult(
          {
            stop: {
              kind: "infra",
              cause: "auth",
              details: `token outage ${i}`,
            },
          },
          { when: whenTurn({ slug: "alpha", step: "implement" }) },
        );
      }
      scriptWork(harness);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      runtime.configs.run.onInfra = "wait-and-retry";
      await writeTask(runtime, task("alpha"));

      const { sleeps, sleep } = sleepRecorder(10);
      await runDispatch(runtime, { ...noBound, iteration: 1, sleep });

      // Auth is an outage under the one policy: turn fallback retries and
      // redispatch backoff absorb the scripted auth stops, so the step
      // completes rather than parking.
      expect(sleeps.length).toBeGreaterThanOrEqual(1);
      const records = await runtime.store.listRecords();
      expect(
        records.some(
          (r) =>
            r.slug === "alpha" &&
            r.step === "implement" &&
            r.stop?.kind === "done",
        ),
      ).toBe(true);
      expect(records.some((r) => r.slug === "alpha" && r.step === "park")).toBe(
        false,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("waits out quota faults and retries the step", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.scriptResult(
        {
          stop: {
            kind: "infra",
            cause: "quota",
            details: "pool spent",
          },
        },
        { when: whenTurn({ slug: "alpha", step: "implement" }) },
      );
      scriptWork(harness);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      runtime.configs.run.onInfra = "wait-and-retry";
      await writeTask(runtime, task("alpha"));

      // The quota latches the pool, so the waits after the backoff are
      // reset-aware unavailable waits. Clearing the pool on the third sleep
      // lets the step finish: outages wait rather than stopping.
      const { sleeps, sleep: record } = sleepRecorder(6);
      const sleep = async (ms: number): Promise<void> => {
        await record(ms);
        if (sleeps.length === 3) {
          runtime.exhaustedPools.clear();
        }
      };
      await runDispatch(runtime, { ...noBound, iteration: 1, sleep });

      expect(sleeps).toHaveLength(3);
      expect(sleeps[0]).toBe(1_000);
      expect(sleeps[1]).toBe(2_000);
      expect(sleeps[2]).toBeGreaterThan(DEFAULT_INFRA_RETRY_MS);
      const records = await runtime.store.listRecords();
      expect(
        records.some(
          (r) =>
            r.slug === "alpha" &&
            r.step === "implement" &&
            r.stop?.kind === "done",
        ),
      ).toBe(true);
      expect(records.some((r) => r.slug === "alpha" && r.step === "park")).toBe(
        false,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("waits out pool exhaustion instead of parking", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptWork(harness);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      runtime.exhaustedPools.set("fake+fake-impl", {
        resetAt: Date.now() + 3_600_000,
      });
      runtime.configs.run.onInfra = "wait-and-retry";
      await writeTask(runtime, task("alpha"));

      const { sleeps, sleep: record } = sleepRecorder(6);
      const sleep = async (ms: number): Promise<void> => {
        await record(ms);
        if (sleeps.length === 3) {
          runtime.exhaustedPools.clear();
        }
      };
      await runDispatch(runtime, { ...noBound, iteration: 1, sleep });

      // A third wait proves the outage class: crash-class faults never
      // wait-and-retry. The first waits are the backoff, then the
      // reset-aware unavailable waits, not the default retry.
      expect(sleeps).toHaveLength(3);
      expect(sleeps[0]).toBe(1_000);
      expect(sleeps[1]).toBe(2_000);
      expect(sleeps[2]).toBeGreaterThan(DEFAULT_INFRA_RETRY_MS);
      const records = await runtime.store.listRecords();
      expect(
        records.some(
          (r) =>
            r.slug === "alpha" &&
            r.step === "implement" &&
            r.stop?.kind === "done",
        ),
      ).toBe(true);
      expect(records.some((r) => r.slug === "alpha" && r.step === "park")).toBe(
        false,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});

describe("outage classification at consult stops", () => {
  it("marks a consult boundary auth stop retryable for the launch", async () => {
    const { repo, goal } = setupFlowRepo({ limits: {} });
    try {
      const cmd = writePipelineScript(
        repo,
        `printf 'outcome: architect design needed\\nsummary: CI requires matrix split\\n'`,
      );
      setDevPipeline(repo, [cmd]);
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await seedConcernRaise(repo, runtime, "dev-1", {
        kind: "failing",
        summary: "CI workflow broken",
      });
      await writeTask(runtime, task("dev-1"));
      harness.script(
        (req, ctx) => {
          const { slug, step } = fakeTurnIdentity(req);
          if (step === "architect") {
            return fakeTurnResult(req, {
              stop: {
                kind: "infra",
                cause: "auth",
                details: "token outage",
              },
            });
          }
          return handleStandardTaskStep(req, ctx, slug!, step!);
        },
        { fallback: true },
      );

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });

      expect(result.reason).toBe("infra");
      expect(result.infraOutage).toBe(true);
      expect(causeText(result.cause)).toContain("auth");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("marks a consult boundary crash stop final for the launch", async () => {
    const { repo, goal } = setupFlowRepo({ limits: {} });
    try {
      const cmd = writePipelineScript(
        repo,
        `printf 'outcome: architect design needed\\nsummary: CI requires matrix split\\n'`,
      );
      setDevPipeline(repo, [cmd]);
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await seedConcernRaise(repo, runtime, "dev-1", {
        kind: "failing",
        summary: "CI workflow broken",
      });
      await writeTask(runtime, task("dev-1"));
      harness.script(
        (req, ctx) => {
          const { slug, step } = fakeTurnIdentity(req);
          if (step === "architect") {
            return fakeTurnResult(req, {
              stop: {
                kind: "infra",
                cause: "crash",
                details: "boom",
              },
            });
          }
          return handleStandardTaskStep(req, ctx, slug!, step!);
        },
        { fallback: true },
      );

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });

      expect(result.reason).toBe("infra");
      expect(result.infraOutage).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("marks dispatch infra with an outage fault retryable for the launch", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      for (let i = 0; i < 9; i += 1) {
        harness.scriptResult(
          {
            stop: {
              kind: "infra",
              cause: "auth",
              details: "temporary token error",
            },
          },
          { when: whenTurn({ slug: "alpha", step: "implement" }) },
        );
      }
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("alpha"));

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });

      expect(result.reason).toBe("infra");
      expect(result.infraOutage).toBe(true);
      expect(causeText(result.cause)).toContain("alpha: auth");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("marks dispatch infra without an outage fault final for the launch", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        () => {
          throw new Error("simulated settle throw");
        },
        { when: whenTurn({ slug: "alpha", step: "implement" }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("alpha"));

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });

      expect(result.reason).toBe("infra");
      expect(result.infraOutage).toBe(false);
      expect(causeText(result.cause)).toContain(
        "alpha: crash: simulated settle throw",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
