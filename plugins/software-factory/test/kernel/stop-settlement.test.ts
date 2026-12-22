import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnResult,
  visibleAskText,
} from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { makeCause } from "../../src/kernel/cause.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import type { TierSlotUse } from "../../src/kernel/flow-types.js";
import { holdsDir, postSteer } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { semaphoresFor } from "../../src/kernel/semaphores.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { createDrainController } from "../../src/kernel/signals.js";
import { noBound } from "../helpers/consult-bound.js";
import { boundaryFixture } from "./boundary-gate-helpers.js";
import { task } from "./helpers.js";
import { scriptThrowingImplement } from "./infra-turn-helpers.js";
import {
  DEFAULT_ALIASES,
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { ALPHA_PLAN } from "./saga-helpers.js";
import { steeredOutcome } from "./saga-turns.js";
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
  try {
    t.a.script(
      (req) =>
        fakeTurnResult(req, {
          stop: { kind: "infra", cause: "quota", details: "capped" },
        }),
      { when: (req) => req.model.id === "ma", fallback: true },
    );
    t.a.script(
      (req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "wrong same-harness leg" }));
        return fakeTurnResult(req);
      },
      { when: (req) => req.model.id === "mb", fallback: true },
    );
    t.b.script(
      (req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "later free leg" }));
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
  } finally {
    cleanupFlowRepo(t.repo);
  }
}

async function stopDuringArchitectTurnStillSettles(): Promise<void> {
  const fx = await boundaryFixture({ tasks: [task("alpha")] });
  try {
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
  } finally {
    cleanupFlowRepo(fx.repo);
  }
}

async function stopDuringEpicConsultKeepsRealFailure(): Promise<void> {
  const { repo, goal, goalDir } = setupFlowRepo({ process: DEPTH_TWO });
  try {
    const harness = new FakeHarness({ id: "fake" });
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
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function stopDuringSteeredHostCollectsChildren(): Promise<void> {
  const { repo, goal, goalDir } = setupFlowRepo({ process: DEPTH_TWO });
  const live = { ready: false, steers: 0 };
  const planPath = path.join(goalDir, "plan.md");
  const alphaPlan = path.join(goalDir, "epics/alpha.md");
  const harness = new FakeHarness({
    id: "fake",
    caps: { subagents: "steer" },
    live: () => ({
      list: async () =>
        live.ready
          ? [{ id: "epic-alpha", agent: "subarchitect", status: "running" }]
          : [],
      steer: async (_id, message) => {
        live.steers += 1;
        const outcomeFile = steeredOutcome(visibleAskText(message));
        fs.appendFileSync(alphaPlan, "\n## child review\n", "utf8");
        fs.appendFileSync(planPath, "\n## child foreign write\n", "utf8");
        fs.mkdirSync(path.dirname(outcomeFile), { recursive: true });
        fs.writeFileSync(
          outcomeFile,
          JSON.stringify({
            status: "done",
            summary: "alpha child answered",
            concerns: [],
            forward: [],
            decision: "continue",
            steerAnswers: [{ steer: "s1", answer: "alpha answered" }],
          }),
          "utf8",
        );
      },
    }),
  });
  try {
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    writeGoalFiles(goalDir);
    const inbox = path.join(goalDir, "mailbox/inbox");
    fs.mkdirSync(inbox, { recursive: true });
    fs.writeFileSync(
      path.join(inbox, "s1.md"),
      "---\nepic: alpha\nurgent: true\n---\n\nAnswer the host.\n",
      "utf8",
    );

    harness.script(
      (req, ctx) => {
        fs.appendFileSync(planPath, "\n## top\n", "utf8");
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
    harness.script(
      (req, ctx) => {
        live.ready = true;
        fs.writeFileSync(path.join(goalDir, "STOP"), "stop\n", "utf8");
        ctx.writeOutcome(outcome({ summary: "hosted alpha" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "subarchitecthost" }), fallback: true },
    );

    const boundary = await runBoundary(runtime, {
      relaunch: false,
      digest: false,
    });
    expect(boundary.stoppedByFile).toBe(true);
    expect(live.steers).toBeGreaterThan(0);
    const records = await runtime.store.listRecords();
    const child = records.find(
      (record) =>
        record.step === "subarchitect" &&
        record.architect === "alpha" &&
        record.outcome?.summary === "alpha child answered",
    );
    expect(child).toBeDefined();
    expect(fs.readFileSync(alphaPlan, "utf8")).toContain("child review");
    expect(fs.readFileSync(planPath, "utf8")).not.toContain(
      "child foreign write",
    );
    const outbox = path.join(goalDir, "mailbox/outbox/steer-s1.md");
    expect(fs.existsSync(outbox)).toBe(true);
    expect(fs.readFileSync(outbox, "utf8")).toContain("alpha answered");
  } finally {
    cleanupFlowRepo(repo);
  }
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
  try {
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
    semaphores.acquire = (names, signal, timeoutMs) => {
      if (!wroteStop && names.includes("pool-pm")) {
        wroteStop = true;
        fs.writeFileSync(path.join(goalDir, "STOP"), "stop\n", "utf8");
        const release = held;
        held = undefined;
        release?.();
      }
      return originalAcquire.call(semaphores, names, signal, timeoutMs);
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
  } finally {
    cleanupFlowRepo(repo);
  }
}
async function abortedArchitectTurnLeavesPendingSteers(): Promise<void> {
  const { repo, goal, goalDir } = setupFlowRepo({
    semaphores: [{ name: "harness-fake", max: 1 }],
    harnessSemaphores: { fake: "harness-fake" },
  });
  try {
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
    semaphores.acquire = (names, signal, timeoutMs) => {
      const pending = originalAcquire.call(
        semaphores,
        names,
        signal,
        timeoutMs,
      );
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
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("STOP settlement and fallback slot waits", () => {
  it(
    "skips a busy same-harness fallback after an infra leg and tries a later free leg",
    sameHarnessFallbackSkipsBusyLegAfterInfra,
    60_000,
  );
  it(
    "settles an architect turn normally even when STOP appears during it",
    stopDuringArchitectTurnStillSettles,
    60_000,
  );
  it(
    "keeps a consult's real failure when STOP appears during its turn",
    stopDuringEpicConsultKeepsRealFailure,
    60_000,
  );
  it(
    "collects hosted children, reconciles plans, and answers steers when STOP appears during the host turn",
    stopDuringSteeredHostCollectsChildren,
    60_000,
  );
  it(
    "ends as stop-file when STOP appears while an exception adjudicator waits for a slot",
    stopDuringExceptionAdjudicatorWait,
    60_000,
  );
  it(
    "leaves pending steers untouched when an architect turn is aborted",
    abortedArchitectTurnLeavesPendingSteers,
    60_000,
  );
});
