import { describe, expect, it } from "bun:test";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { INFRA_CRASH_LIMIT } from "../../src/kernel/fault-class.js";
import { DEFAULT_INFRA_RETRY_MS } from "../../src/kernel/launch-bounds.js";
import { DECIDE_STEP } from "../../src/kernel/pending-signal.js";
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
  scriptStallLeave,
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

describe("crash retry bound", () => {
  it("parks a deterministically crashing slug after the bound instead of waiting forever", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      const throwing = () => {
        throw new Error("simulated settle throw");
      };
      harness.script(throwing, {
        when: whenTurn({ slug: "alpha", step: "implement" }),
        fallback: true,
      });
      harness.script(throwing, {
        when: whenTurn({ step: DECIDE_STEP }),
        fallback: true,
      });
      scriptStallLeave(harness, ["alpha"]);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      runtime.configs.run.onInfra = "wait-and-retry";
      await writeTask(runtime, task("alpha"));

      const { sleeps, sleep } = sleepRecorder(INFRA_CRASH_LIMIT + 4);
      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        sleep,
      });

      expect(result.reason).toBe("boundary");
      expect(sleeps).toHaveLength(INFRA_CRASH_LIMIT);
      expect(sleeps.every((ms) => ms === DEFAULT_INFRA_RETRY_MS)).toBe(true);
      const records = await runtime.store.listRecords();
      const crashes = records.filter(
        (r) =>
          r.slug === "alpha" &&
          r.stop?.kind === "infra" &&
          r.stop.cause === "crash",
      );
      expect(crashes).toHaveLength(INFRA_CRASH_LIMIT + 1);
      const park = records.find((r) => r.slug === "alpha" && r.step === "park");
      expect(park?.cause?.kind).toBe("infra-repeat");
      expect(park?.cause?.detail).toContain("crash: simulated settle throw");
      expect(park?.cause?.detail).toContain("parked, not retried");
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.alpha?.status).toBe("parked");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("waits out auth faults past the crash bound and retries the step", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      for (let i = 0; i < INFRA_CRASH_LIMIT + 1; i += 1) {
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

  it("waits out quota faults past the crash bound and retries the step", async () => {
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
      // reset-aware unavailable waits. Clearing past the bound proves the
      // outage class: a crash would have parked without waiting again.
      const { sleeps, sleep: record } = sleepRecorder(6);
      const sleep = async (ms: number): Promise<void> => {
        await record(ms);
        if (sleeps.length === INFRA_CRASH_LIMIT + 1) {
          runtime.exhaustedPools.clear();
        }
      };
      await runDispatch(runtime, { ...noBound, iteration: 1, sleep });

      expect(sleeps).toHaveLength(INFRA_CRASH_LIMIT + 1);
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

  it("waits out pool exhaustion past the crash bound instead of parking", async () => {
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
        if (sleeps.length === INFRA_CRASH_LIMIT + 1) {
          runtime.exhaustedPools.clear();
        }
      };
      await runDispatch(runtime, { ...noBound, iteration: 1, sleep });

      // A third wait proves the outage class: a crash would have parked at the
      // bound without waiting again. The first waits are the backoff, then the
      // reset-aware unavailable waits, not the default retry.
      expect(sleeps).toHaveLength(INFRA_CRASH_LIMIT + 1);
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

  it("bounds crashes separately from earlier quota backoffs and counts only crashes", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      for (let i = 0; i < 2; i += 1) {
        harness.scriptResult(
          {
            stop: {
              kind: "infra",
              cause: "quota",
              details: `pool spent ${i}`,
            },
          },
          { when: whenTurn({ slug: "alpha", step: "implement" }) },
        );
      }
      const throwing = () => {
        throw new Error("simulated settle throw");
      };
      harness.script(throwing, {
        when: whenTurn({ slug: "alpha", step: "implement" }),
        fallback: true,
      });
      harness.script(throwing, {
        when: whenTurn({ step: DECIDE_STEP }),
        fallback: true,
      });
      scriptStallLeave(harness, ["alpha"]);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      runtime.configs.run.onInfra = "wait-and-retry";
      await writeTask(runtime, task("alpha"));

      // The quotas latch the pool; clear it after every sleep so the latched
      // alias never blocks the turns whose faults this test counts.
      const { sleeps, sleep: record } = sleepRecorder(INFRA_CRASH_LIMIT + 4);
      const sleep = async (ms: number): Promise<void> => {
        await record(ms);
        runtime.exhaustedPools.clear();
      };
      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        sleep,
      });

      expect(result.reason).toBe("boundary");
      // Two quota backoffs, then the crash class earns its own two waits.
      expect(sleeps).toEqual([
        1_000,
        2_000,
        DEFAULT_INFRA_RETRY_MS,
        DEFAULT_INFRA_RETRY_MS,
      ]);
      const records = await runtime.store.listRecords();
      const crashes = records.filter(
        (r) =>
          r.slug === "alpha" &&
          r.stop?.kind === "infra" &&
          r.stop.cause === "crash",
      );
      expect(crashes).toHaveLength(INFRA_CRASH_LIMIT + 1);
      const park = records.find((r) => r.slug === "alpha" && r.step === "park");
      expect(park?.cause?.kind).toBe("infra-repeat");
      expect(park?.cause?.detail).toContain(
        `crashed ${INFRA_CRASH_LIMIT + 1} times`,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});

describe("crash retry bound consult stops", () => {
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
