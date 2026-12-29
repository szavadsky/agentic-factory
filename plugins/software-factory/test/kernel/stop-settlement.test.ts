import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { makeCause } from "../../src/kernel/cause.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import type { TierSlotUse } from "../../src/kernel/flow-types.js";
import { holdsDir, postSteer } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { semaphoresFor } from "../../src/kernel/semaphores.js";
import { createDrainController } from "../../src/kernel/signals.js";
import { noBound } from "../helpers/consult-bound.js";
import { boundaryFixture } from "./boundary-gate-helpers.js";
import { task } from "./helpers.js";
import { scriptThrowingImplement } from "./infra-turn-helpers.js";
import {
  DEFAULT_ALIASES,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { ALPHA_PLAN } from "./saga-helpers.js";
import { writeHold } from "./steer-helpers.js";
import { outcome } from "./test-env.js";
import { implementerVars, tierRuntime } from "./tier-fallback-helpers.js";

const DEPTH_TWO = { hierarchy: { depth: 2 } };

const CONSULT_PLAN = `# Milestone 1

## Architect register

- epic \`alpha\` | architect \`subarchitect\` | plan \`epics/alpha.md\` | scope \`alpha.txt\` | opened i1 | active
`;

const INFRA_PROCESS = {
  ingestion: [
    { id: "branch" },
    { id: "front" },
    { id: "infra", prompt: "infra", alias: "pm" },
  ],
};

function writeGoalFiles(goalDir: string): void {
  fs.mkdirSync(path.join(goalDir, "epics"), { recursive: true });
  fs.writeFileSync(
    path.join(goalDir, "intent.md"),
    "# Goal\n\nTest goal.\n",
    "utf8",
  );
  fs.writeFileSync(path.join(goalDir, "plan.md"), CONSULT_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/alpha.md"), ALPHA_PLAN, "utf8");
}

async function sameHarnessFallbackSkipsBusyLegAfterInfra(): Promise<void> {
  const t = await tierRuntime({
    harness: "a",
    model: "ma",
    subscription: "pool-a",
    fallbacks: [
      { model: "mb", subscription: "pool-b" },
      { harness: "b", model: "mc", subscription: "pool-c" },
    ],
  });
  t.a.script(
    (req) =>
      fakeTurnResult(req, {
        stop: { kind: "infra", cause: "quota", details: "capped" },
      }),
    { when: (req) => req.model.id === "ma", fallback: true },
  );
  t.a.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "wrong same-harness leg",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => req.model.id === "mb", fallback: true },
  );
  t.b.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({ ending: { ending: "integrate" }, summary: "later free leg" }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => req.model.id === "mc", fallback: true },
  );
  let waitedOnBusyFallback = false;
  const slots: TierSlotUse = {
    tryUseTier: (tier) => tier.model.id !== "mb",
    useTier: async (tier) => {
      if (tier.model.id === "mb") waitedOnBusyFallback = true;
    },
  };
  const result = await runAgentTurn(t.runtime, {
    target: resolveTurn(t.runtime, "implementer", "implementer"),
    cwd: t.repo.dir,
    meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
    vars: implementerVars,
    expectation: "any",
    tierSlots: slots,
  });

  expect(waitedOnBusyFallback).toBe(false);
  expect(result.record.model).toEqual({ id: "mc" });
  expect(result.record.stop).toEqual({ kind: "done" });
  expect(result.outcome?.summary).toBe("later free leg");
  expect(t.a.calls.map((call) => call.model.id)).toEqual(["ma"]);
  expect(t.b.calls).toHaveLength(1);
}

async function stopDuringArchitectTurnStillSettles(): Promise<void> {
  const fx = await boundaryFixture({ tasks: [task("alpha")] });
  fx.harness.script(
    (req, ctx) => {
      fs.writeFileSync(
        path.join(fx.runtime.store.goalDir, "STOP"),
        "stop\n",
        "utf8",
      );
      fs.appendFileSync(fx.runtime.store.plans.path, "\n## ruling\n", "utf8");
      fs.appendFileSync(
        path.join(fx.runtime.store.tasks.dir, "alpha.md"),
        "\n- architect edit\n",
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "ruled", decision: "continue" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }), fallback: true },
  );

  const boundary = await runBoundary(fx.runtime, {
    relaunch: true,
    digest: false,
  });
  expect(boundary.decision).toBe("blocked");
  expect(boundary.cause).toContain("architect modified task file");
  expect(boundary.stoppedByFile).toBeUndefined();
}

async function stopDuringEpicConsultKeepsRealFailure(): Promise<void> {
  const { repo, goal, goalDir } = setupFlowRepo({ process: DEPTH_TWO });
  const harness = new FakeHarness({
    id: "fake",
  });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  writeGoalFiles(goalDir);
  await writeTask(runtime, task("alpha.build", { epic: "alpha" }));

  harness.script(
    (req, ctx) => {
      fs.appendFileSync(runtime.store.plans.path, "\n## top\n", "utf8");
      ctx.writeOutcome(
        outcome({
          summary: "planned",
          decision: "continue",
          epicConsults: ["alpha"],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }), fallback: true },
  );
  let subCalls = 0;
  harness.script(
    (req, ctx) => {
      subCalls += 1;
      fs.writeFileSync(path.join(goalDir, "STOP"), "stop\n", "utf8");
      fs.appendFileSync(
        path.join(runtime.store.tasks.dir, "alpha.build.md"),
        "\n- sub edit\n",
        "utf8",
      );
      fs.appendFileSync(
        path.join(goalDir, "epics/alpha.md"),
        "\n## child\n",
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "alpha done", decision: "done" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "subarchitect" }), fallback: true },
  );

  const boundary = await runBoundary(runtime, {
    relaunch: false,
    digest: false,
  });
  expect(subCalls).toBe(1);
  expect(boundary.decision).toBe("blocked");
  expect(boundary.cause).toContain("modified task file");
  expect(boundary.stoppedByFile).toBeUndefined();
}

async function stopDuringExceptionAdjudicatorWait(): Promise<void> {
  const { repo, goal, goalDir } = setupFlowRepo({
    process: INFRA_PROCESS,
    semaphores: [
      { name: "overall", max: 2 },
      { name: "pool-pm", max: 1 },
    ],
    limits: { overallSemaphore: "overall" },
    aliases: {
      ...DEFAULT_ALIASES,
      pm: { harness: "fake", model: "fake-pm", subscription: "pool-pm" },
    },
  });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const impl = { calls: 0 };
  scriptThrowingImplement(harness, impl);
  await writeTask(runtime, task("alpha"));

  const semaphores = semaphoresFor(runtime.configs);
  let held: (() => void) | undefined = semaphores.tryAcquire(["pool-pm"]);
  expect(held).toBeDefined();
  const originalAcquire = semaphores.acquire;
  let wroteStop = false;
  semaphores.acquire = (names, signal) => {
    if (!wroteStop && names.includes("pool-pm")) {
      wroteStop = true;
      fs.writeFileSync(path.join(goalDir, "STOP"), "stop\n", "utf8");
      const release = held;
      held = undefined;
      release?.();
    }
    return originalAcquire.call(semaphores, names, signal);
  };
  try {
    const result = await runDispatch(runtime, {
      ...noBound,
      iteration: 1,
    });
    expect(impl.calls).toBe(1);
    expect(wroteStop).toBe(true);
    expect(result.reason).toBe("stop-file");
    expect(result.cause?.kind).toBe("boundary");
  } finally {
    semaphores.acquire = originalAcquire;
    held?.();
  }
}
async function abortedArchitectTurnLeavesPendingSteers(): Promise<void> {
  const { repo, goal, goalDir } = setupFlowRepo({
    semaphores: [{ name: "harness-fake", max: 1 }],
    harnessSemaphores: { fake: "harness-fake" },
  });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await runtime.store.appendRecord(
    { iteration: 1, step: PLAN_CHECK_STEP, round: 1, actor: "agent" },
    {
      ok: true,
      outcome: outcome({
        planCheck: {
          verdict: "architect",
          evidence: [],
          followUps: [],
          concerns: [],
        },
      }),
    },
  );
  fs.writeFileSync(
    runtime.store.plans.path,
    "# Plan\n\n- alpha — Alpha.\n",
    "utf8",
  );
  await postSteer(runtime.store, "s1", "Hold beta until answered.");
  await postSteer(
    runtime.store,
    "s2",
    "---\nat: boundary\n---\nKeep gamma steady.",
  );
  writeHold(runtime, "s1", []);
  writeHold(runtime, "s2", []);
  await runtime.store.appendRecord(
    scriptMeta(1, "steer-presented", { slug: "s1" }),
    { ok: false, cause: makeCause("steer", "seeded presentation") },
  );
  const controller = createDrainController(() => Promise.resolve());
  runtime.signals = controller;
  const semaphores = semaphoresFor(runtime.configs);
  const held = semaphores.tryAcquire(["harness-fake"]);
  expect(held).toBeDefined();
  let enteredWait!: () => void;
  const waiting = new Promise<void>((resolve) => {
    enteredWait = resolve;
  });
  const originalAcquire = semaphores.acquire;
  let sawWait = false;
  semaphores.acquire = (names, signal) => {
    const pending = originalAcquire.call(semaphores, names, signal);
    if (!sawWait && names.includes("harness-fake")) {
      sawWait = true;
      enteredWait();
    }
    return pending;
  };
  try {
    const running = runBoundary(runtime, {
      iteration: 1,
      relaunch: false,
      digest: false,
    });
    await waiting;
    controller.handleSignal("SIGINT");
    controller.handleSignal("SIGINT");
    const boundary = await running;
    expect(boundary.decision).toBe("blocked");
    expect(boundary.cause).toContain("cancelled");
    const records = await runtime.store.listRecords();
    const architect = records.find((record) => record.step === "architect");
    expect(architect?.stop).toEqual({ kind: "cancelled" });
    expect(architect?.outcome).toBeUndefined();
    expect(
      records.filter((record) => record.step === "steer-unanswered"),
    ).toEqual([]);
    expect(
      records.filter(
        (record) => record.step === "steer-presented" && record.slug === "s2",
      ),
    ).toEqual([]);
    expect(
      records.filter(
        (record) => record.step === "steer-presented" && record.slug === "s1",
      ),
    ).toHaveLength(1);
    expect(
      fs.existsSync(path.join(goalDir, "mailbox/outbox/steer-s1.md")),
    ).toBe(false);
    expect(fs.existsSync(path.join(holdsDir(runtime.store), "s1.yaml"))).toBe(
      true,
    );
  } finally {
    semaphores.acquire = originalAcquire;
    held?.();
  }
}

describe("STOP settlement and fallback slot waits", () => {
  it(
    "skips a busy same-harness fallback after an infra leg and tries a later free leg",
    sameHarnessFallbackSkipsBusyLegAfterInfra,
  );
  it(
    "settles an architect turn normally even when STOP appears during it",
    stopDuringArchitectTurnStillSettles,
  );
  it(
    "keeps a consult's real failure when STOP appears during its turn",
    stopDuringEpicConsultKeepsRealFailure,
  );
  it(
    "ends as stop-file when STOP appears while an exception adjudicator waits for a slot",
    stopDuringExceptionAdjudicatorWait,
  );
  it(
    "leaves pending steers untouched when an architect turn is aborted",
    abortedArchitectTurnLeavesPendingSteers,
  );
});
