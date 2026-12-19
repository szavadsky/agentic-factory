import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnIdentity } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { scriptMeta } from "../../src/kernel/record.js";
import {
  architectCalled,
  boundaryFixture,
  expectConsult,
  planCheckCalls,
  scriptConsult,
} from "./boundary-gate-helpers.js";
import { CONCERN_ID, recordConcern } from "./concern-fixtures.js";
import { cause, deriveState, task } from "./helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";
import { writeHold } from "./steer-helpers.js";
import { outcome } from "./test-env.js";

async function seedSpentCheckerRound(
  runtime: Awaited<ReturnType<typeof boundaryFixture>>["runtime"],
): Promise<void> {
  await runtime.store.appendRecord(
    { iteration: 1, step: PLAN_CHECK_STEP, round: 1, actor: "agent" },
    {
      ok: true,
      outcome: outcome({
        planCheck: {
          verdict: "progress",
          evidence: [],
          followUps: [],
          concerns: [],
        },
      }),
    },
  );
}

function registerSkipTests(): void {
  it("skips the consult when ready and productive pending work exist and the checker continues nothing", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["alpha"] })],
    });
    try {
      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
      });
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(boundary.cause).toContain("consult skipped");
      expect(consulted).toBe(false);
      expect(architectCalled(fx.harness)).toBe(false);
      expect(
        fx.harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === PLAN_CHECK_STEP,
        ),
      ).toHaveLength(1);
      const state = await deriveState(fx.runtime);
      expect(state.tasks.alpha?.status).toBe("ready");
      expect(state.tasks.beta?.status).toBe("pending");
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("skips again when the checker budget is spent after a clean progress round", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["alpha"] })],
      planCheckRounds: 1,
    });
    try {
      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
      });
      const first = await runBoundary(fx.runtime, { relaunch: false });
      const second = await runBoundary(fx.runtime, { relaunch: false });
      expect(first.decision).toBe("continue");
      expect(second.decision).toBe("continue");
      expect(second.cause).toContain("consult skipped");
      expect(consulted).toBe(false);
      expect(
        fx.harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === PLAN_CHECK_STEP,
        ),
      ).toHaveLength(1);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("skips ready-only work when the checker budget is available", async () => {
    const fx = await boundaryFixture({ tasks: [task("alpha")] });
    try {
      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
      });
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(boundary.cause).toContain("consult skipped");
      expect(consulted).toBe(false);
      expect(architectCalled(fx.harness)).toBe(false);
      expect(planCheckCalls(fx)).toBe(1);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("skips ready-only work when this boundary's checker round just spends the budget", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha")],
      planCheckRounds: 1,
    });
    try {
      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
      });
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(boundary.cause).toContain("consult skipped");
      expect(consulted).toBe(false);
      expect(architectCalled(fx.harness)).toBe(false);
      expect(planCheckCalls(fx)).toBe(1);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("skips ready-only work when the checker budget is already spent", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha")],
      planCheckRounds: 1,
      prepare: async (runtime) => {
        await seedSpentCheckerRound(runtime);
      },
    });
    try {
      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
      });
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(boundary.cause).toContain("consult skipped");
      expect(consulted).toBe(false);
      expect(architectCalled(fx.harness)).toBe(false);
      expect(planCheckCalls(fx)).toBe(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);
}

function registerExhaustedAndBlockedTests(): void {
  it("consults when the plan is genuinely exhausted (no open work remains)", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha")],
      prepare: async (runtime) => {
        await runtime.store.appendRecord(
          scriptMeta(1, "merge", { slug: "alpha" }),
          { ok: true, commit: "alpha-commit" },
        );
      },
    });
    try {
      await expectConsult(fx);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("consults when no dispatchable ready work remains", async () => {
    const fx = await boundaryFixture({
      tasks: [task("beta", { deps: ["alpha"] })],
    });
    try {
      await expectConsult(fx);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("consults when the only ready work is a continuation whose base is not parked", async () => {
    const fx = await boundaryFixture({
      tasks: [
        task("beta", { base: "gone" }),
        task("delta", { deps: ["beta"] }),
      ],
    });
    try {
      await expectConsult(fx);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 300_000);

  it("skips the consult when independent ready work and productive pending work remain behind a refused continuation", async () => {
    const fx = await boundaryFixture({
      tasks: [
        task("beta", { base: "gone" }),
        task("gamma"),
        task("delta", { deps: ["gamma"] }),
      ],
    });
    try {
      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
      });
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(boundary.cause).toContain("consult skipped");
      expect(consulted).toBe(false);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 300_000);

  it("consults when the pending work behind ready work is blocked on the architect", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["ghost"] })],
    });
    try {
      await expectConsult(fx);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("consults when pending work depends on a parked task left for the architect", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["gamma"] }), task("gamma")],
      prepare: async (runtime) => {
        await runtime.store.appendRecord(
          scriptMeta(1, "park", { slug: "gamma", round: 1 }),
          { ok: true, cause: cause("failed: gamma could not finish") },
        );
      },
    });
    try {
      await expectConsult(fx);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);
}

function registerHeldPendingTests(): void {
  it("consults when a pending boundary steer holds all the remaining work", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["alpha"] })],
      prepare: async (runtime) => {
        await postSteer(
          runtime.store,
          "s1",
          "---\nat: boundary\n---\nHold the wave and rule.\n",
        );
        writeHold(runtime, "s1", ["alpha", "beta"]);
      },
    });
    try {
      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
        answerSteer: "s1",
      });
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.stop).toBeUndefined();
      expect(consulted).toBe(true);
      expect(
        fs.existsSync(
          path.join(fx.runtime.store.goalDir, "mailbox/outbox/steer-s1.md"),
        ),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("skips the consult when an open concern holds the pending work behind ready work", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["alpha"] })],
      prepare: async (runtime) => {
        await recordConcern(runtime, "reporter");
        writeHold(runtime, CONCERN_ID, ["beta"]);
      },
    });
    try {
      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
      });
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(boundary.cause).toContain("consult skipped");
      expect(consulted).toBe(false);
      expect(architectCalled(fx.harness)).toBe(false);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("skips the consult when an open concern holds the pending work behind ready work and this boundary's checker round just spends the budget", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["alpha"] })],
      planCheckRounds: 1,
      prepare: async (runtime) => {
        await recordConcern(runtime, "reporter");
        writeHold(runtime, CONCERN_ID, ["beta"]);
      },
    });
    try {
      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
      });
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(boundary.cause).toContain("consult skipped");
      expect(consulted).toBe(false);
      expect(architectCalled(fx.harness)).toBe(false);
      expect(planCheckCalls(fx)).toBe(1);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("skips the consult when an open concern holds the pending work behind ready work and the checker budget is already spent", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["alpha"] })],
      planCheckRounds: 1,
      prepare: async (runtime) => {
        await recordConcern(runtime, "reporter");
        writeHold(runtime, CONCERN_ID, ["beta"]);
        await seedSpentCheckerRound(runtime);
      },
    });
    try {
      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
      });
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(boundary.cause).toContain("consult skipped");
      expect(consulted).toBe(false);
      expect(architectCalled(fx.harness)).toBe(false);
      expect(planCheckCalls(fx)).toBe(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("consults when an open concern holds all the remaining work", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["alpha"] })],
      prepare: async (runtime) => {
        await recordConcern(runtime, "reporter");
        writeHold(runtime, CONCERN_ID, ["alpha", "beta"]);
      },
    });
    try {
      await expectConsult(fx);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("skips the consult for an open CI/CD concern while the plan checker runs", async () => {
    const fx = await boundaryFixture({
      tasks: [
        task("alpha"),
        task("beta", { deps: ["alpha"] }),
        task("reporter"),
      ],
      prepare: async (runtime) => {
        await runtime.store.appendRecord(
          {
            iteration: 1,
            slug: "reporter",
            step: "implement",
            round: 1,
            actor: "agent",
          },
          {
            ok: true,
            outcome: outcome({
              summary: "CI is red",
              cicdConcern: {
                kind: "failing",
                summary: "goal-branch tests fail",
              },
            }),
          },
        );
      },
    });
    try {
      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
      });
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(consulted).toBe(false);
      expect(architectCalled(fx.harness)).toBe(false);
      expect(boundary.decision).toBe("continue");
      expect(boundary.stop).toBeUndefined();
      expect(
        fx.harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === PLAN_CHECK_STEP,
        ).length,
      ).toBeGreaterThanOrEqual(1);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("consults when no plan exists, leaving front classification untouched", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha"), task("beta", { deps: ["alpha"] })],
      plan: false,
    });
    try {
      await expectConsult(fx);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);
}

describe("boundary consult gate", () => {
  registerSkipTests();
  registerExhaustedAndBlockedTests();
  registerHeldPendingTests();
});
