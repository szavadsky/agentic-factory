/**
 * Every listed orchestration step against a fake outage: the step waits
 * (the recorded infra sleep), reruns the same turn, and uses the rerun's
 * result. An exhausted outage propagates as the step's infra stop; the
 * step's first attempt keeps its infra record, never a done outcome.
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnResult,
  type FakeTurnHandler,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { runEpicCheckStage } from "../../src/kernel/dispatch-epic-check.js";
import { runFront } from "../../src/kernel/front.js";
import { carryIntentSteers } from "../../src/kernel/intent.js";
import type { Steer } from "../../src/kernel/mailbox.js";
import { PACK_PREP_STEP, runPackPreparer } from "../../src/kernel/pack-prep.js";
import {
  PLAN_CHECK_STEP,
  runPlanCheck,
  runPlanCheckRound,
} from "../../src/kernel/plan-check.js";
import { goalPlan } from "../../src/kernel/plan-file.js";
import {
  PLAN_REVIEW_STEP,
  runPlanReview,
} from "../../src/kernel/plan-review.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { createDrainController } from "../../src/kernel/signals.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import type { KernelRuntime, StepRecord } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import {
  alphaCheck,
  dispatchState,
  FLAG_ON,
  progressChecker,
  sagaGoal,
} from "./epic-drain-helpers.js";
import { cause, causeText, task } from "./helpers.js";
import { FINDINGS, reviewed } from "./plan-review-fixtures.js";
import { ALPHA_PLAN, GOAL_PLAN } from "./saga-helpers.js";
import {
  cleanupFlowRepo,
  type FlowRepoOptions,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const ALIASES = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  digest: { harness: "fake", model: "fake-digest" },
  implementer: { harness: "fake", model: "fake-impl" },
  researcher: { harness: "fake", model: "fake-research" },
  reviewer: { harness: "fake", model: "fake-review" },
  qa: { harness: "fake", model: "fake-qa" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

/** Puts the runtime in wait-and-retry mode with a recording sleep. */
function waitingOutage(runtime: KernelRuntime): number[] {
  runtime.configs.run.onInfra = "wait-and-retry";
  const sleeps: number[] = [];
  runtime.sleep = async (ms) => {
    sleeps.push(ms);
  };
  return sleeps;
}

/** A turn that stops on a provider auth outage. */
function authOutage(): FakeTurnHandler {
  return (req) =>
    fakeTurnResult(req, {
      stop: { kind: "infra", cause: "auth", details: "token outage" },
    });
}

type ScriptWhen = NonNullable<
  NonNullable<Parameters<FakeHarness["script"]>[1]>["when"]
>;

/**
 * Scripts three auth stops: a turn's in-turn fallback retries consume three
 * auth stops before the outage surfaces to the step.
 */
function scriptAuthOutages(harness: FakeHarness, when: ScriptWhen): void {
  for (let attempt = 0; attempt < 3; attempt++) {
    harness.script(authOutage(), { when });
  }
}

/** One closed goal plan-check record, spending a goal `planCheckRounds` round. */
async function seedGoalCheck(runtime: KernelRuntime): Promise<void> {
  await runtime.store.appendRecord(
    { iteration: 0, step: PLAN_CHECK_STEP, round: 1, actor: "agent" },
    {
      stop: { kind: "done" },
      outcome: outcome({
        summary: "plan progresses",
        planCheck: { verdict: "progress", evidence: [], followUps: [] },
      }),
    },
  );
}

/** Writes the beta task and its one-line goal plan. */
async function betaPlan(runtime: KernelRuntime): Promise<void> {
  await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "plan.md"),
    "# Plan\n\n- beta — Beta.\n",
    "utf8",
  );
}

/** The agent records for one step, in order. */
async function stepRecords(runtime: KernelRuntime, step: string) {
  return (await runtime.store.listRecords()).filter(
    (record) => record.step === step && record.actor === "agent",
  );
}

/**
 * Asserts the outage trail: the last attempt finished with a done outcome,
 * and every earlier attempt stopped on infra without an outcome.
 */
function expectOutageAttemptsThenDone(records: readonly StepRecord[]): void {
  expect(records.at(-1)?.outcome?.status).toBe("done");
  for (const prior of records.slice(0, -1)) {
    expect(prior.stop?.kind).toBe("infra");
    expect(prior.outcome).toBeUndefined();
  }
}

/**
 * Runs one step in its own flow repo against a scripted auth outage: the step
 * waits, reruns the same turn, and the rerun is answered by `respond`.
 */
async function outageStep<R>(opts: {
  when: ScriptWhen;
  respond: FakeTurnHandler;
  prepare?: (runtime: KernelRuntime) => Promise<void>;
  repo?: FlowRepoOptions;
  run: (runtime: KernelRuntime, sleeps: number[]) => Promise<R>;
}): Promise<{ result: R; sleeps: number[]; records: StepRecord[] }> {
  const { repo, goal } = setupFlowRepo({ aliases: ALIASES, ...opts.repo });
  try {
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    await opts.prepare?.(runtime);
    const sleeps = waitingOutage(runtime);
    scriptAuthOutages(harness, opts.when);
    harness.script(opts.respond, { when: opts.when });
    const result = await opts.run(runtime, sleeps);
    return { result, sleeps, records: await runtime.store.listRecords() };
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("plan checker outage", () => {
  it("waits, reruns the checker turn, and uses its verdict", async () => {
    const {
      result: turn,
      sleeps,
      records,
    } = await outageStep({
      when: whenTurn({ step: PLAN_CHECK_STEP }),
      respond: (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "plan progresses",
            planCheck: { verdict: "progress", evidence: [], followUps: [] },
          }),
        );
        return fakeTurnResult(req);
      },
      prepare: betaPlan,
      run: async (runtime) => {
        const state = derive(
          await runtime.store.listTasks(),
          await runtime.store.listRecords(),
          runtime.configs.process.flows,
        );
        return runPlanCheck(runtime, { iteration: 1, round: 1, state });
      },
    });

    expect(turn.verdict).toBe("progress");
    expect(turn.infra).toBeUndefined();
    expect(sleeps.length).toBeGreaterThanOrEqual(1);
    const checks = records.filter(
      (record) => record.step === PLAN_CHECK_STEP && record.actor === "agent",
    );
    expectOutageAttemptsThenDone(checks);
  }, 180_000);

  it("an exhausted outage stops the boundary as infra, never as checked", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await betaPlan(runtime);
      scriptAuthOutages(harness, whenTurn({ step: PLAN_CHECK_STEP }));

      const boundary = await runBoundary(runtime, {
        relaunch: false,
        iteration: 1,
      });

      expect(boundary.decision).toBe("blocked");
      expect(boundary.stop?.cause).toBe("auth");
      const records = await runtime.store.listRecords();
      expect(records.some((r) => r.step === "architect")).toBe(false);
      const checks = records.filter((r) => r.step === PLAN_CHECK_STEP);
      expect(checks).toHaveLength(1);
      expect(checks[0]?.outcome).toBeUndefined();
      expect(checks[0]?.stop?.kind).toBe("infra");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 180_000);

  it("a drain signal during the wait ends it without rerunning", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await betaPlan(runtime);
      scriptAuthOutages(harness, whenTurn({ step: PLAN_CHECK_STEP }));
      const signals = createDrainController(() => Promise.resolve());
      runtime.signals = signals;
      const sleeps = waitingOutage(runtime);
      const recordSleep = runtime.sleep;
      let firstSleep = true;
      runtime.sleep = async (ms) => {
        await recordSleep?.(ms);
        if (firstSleep) {
          firstSleep = false;
          await signals.handleSignal("SIGTERM");
        }
      };

      const boundary = await runBoundary(runtime, {
        relaunch: false,
        iteration: 1,
      });

      expect(boundary.decision).toBe("blocked");
      expect(boundary.stop?.cause).toBe("auth");
      expect(sleeps).toHaveLength(1);
      const checks = (await runtime.store.listRecords()).filter(
        (r) => r.step === PLAN_CHECK_STEP,
      );
      expect(checks).toHaveLength(1);
      expect(checks[0]?.stop?.kind).toBe("infra");
      expect(checks[0]?.outcome).toBeUndefined();
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 180_000);
});

describe("epic checker outage", () => {
  it.skipIf(process.platform === "win32")(
    "waits, reruns the epic check, and uses its verdict",
    async () => {
      const ctx = await sagaGoal(FLAG_ON);
      try {
        await writeTask(ctx.runtime, task("alpha.build", { epic: "alpha" }));
        const sleeps = waitingOutage(ctx.runtime);
        scriptAuthOutages(ctx.harness, alphaCheck);
        ctx.harness.script(progressChecker(), { when: alphaCheck });

        const stop = await runEpicCheckStage(dispatchState(ctx.runtime));

        expect(stop).toBeUndefined();
        expect(sleeps.length).toBeGreaterThanOrEqual(1);
        const checks = (await ctx.runtime.store.listRecords()).filter(
          (r) => r.step === PLAN_CHECK_STEP && r.architect === "alpha",
        );
        expectOutageAttemptsThenDone(checks);
      } finally {
        cleanupFlowRepo(ctx.repo);
      }
    },
    180_000,
  );
});

describe("dispatch-side checker outage", () => {
  it("an exhausted mid-iteration plan checker ends the wave as a resumable infra stop", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: ALIASES,
      limits: { planCheckRounds: 2 },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      // A missing dep keeps the task out of dispatch with its plan still open.
      await writeTask(runtime, task("beta", { deps: ["gone"] }));
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "# Plan\n\n- beta — Beta.\n",
        "utf8",
      );
      scriptAuthOutages(harness, whenTurn({ step: PLAN_CHECK_STEP }));

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });

      expect(result.reason).toBe("infra");
      expect(result.infraOutage).toBe(true);
      expect(causeText(result.cause)).toContain(
        "plan checker stopped on infrastructure: auth: token outage",
      );
      const checks = await stepRecords(runtime, PLAN_CHECK_STEP);
      expect(checks).toHaveLength(1);
      expect(checks[0]?.outcome).toBeUndefined();
      expect(checks[0]?.stop).toMatchObject({ kind: "infra", cause: "auth" });

      // A relaunch resumes: the check the stop never closed runs again.
      const second = new FakeHarness({ id: "fake" });
      const relaunched = await makeRuntime(repo, goal, { fake: second });
      second.script(progressChecker(), {
        when: whenTurn({ step: PLAN_CHECK_STEP }),
      });
      const resumed = await runDispatch(relaunched, {
        ...noBound,
        iteration: 1,
      });
      expect(resumed.reason).not.toBe("infra");
      const rerun = await stepRecords(relaunched, PLAN_CHECK_STEP);
      expect(rerun).toHaveLength(2);
      expect(rerun[1]?.stop?.kind).toBe("done");
      expect(rerun[1]?.outcome?.planCheck?.verdict).toBe("progress");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 180_000);

  it.skipIf(process.platform === "win32")(
    "an exhausted epic checker ends the wave as a resumable infra stop",
    async () => {
      const { repo, goal } = setupFlowRepo({
        process: FLAG_ON,
        aliases: ALIASES,
        limits: { planCheckRounds: 2 },
      });
      try {
        const harness = new FakeHarness({ id: "fake" });
        const runtime = await makeRuntime(repo, goal, { fake: harness });
        fs.mkdirSync(path.join(runtime.store.goalDir, "epics"), {
          recursive: true,
        });
        fs.writeFileSync(
          path.join(runtime.store.goalDir, "plan.md"),
          GOAL_PLAN,
          "utf8",
        );
        fs.writeFileSync(
          path.join(runtime.store.goalDir, "epics/alpha.md"),
          ALPHA_PLAN,
          "utf8",
        );
        // A missing dep keeps the task out of dispatch with its epic still open.
        await writeTask(
          runtime,
          task("alpha.build", { epic: "alpha", deps: ["gone"] }),
        );
        // The goal's rounds are spent, so the wave end reaches the epics.
        for (let round = 0; round < runtime.limits.planCheckRounds; round++)
          await seedGoalCheck(runtime);
        scriptAuthOutages(harness, alphaCheck);

        const result = await runDispatch(runtime, {
          ...noBound,
          iteration: 1,
        });

        expect(result.reason).toBe("infra");
        expect(result.infraOutage).toBe(true);
        expect(causeText(result.cause)).toContain(
          "epic plan checker stopped on infrastructure: auth: token outage",
        );
        expect(result.drainedEpics).toBeUndefined();
        const checks = (await stepRecords(runtime, PLAN_CHECK_STEP)).filter(
          (record) => record.iteration === 1,
        );
        expect(checks.map((record) => record.architect)).toEqual(["alpha"]);
        expect(checks[0]?.outcome).toBeUndefined();
        expect(checks[0]?.stop).toMatchObject({ kind: "infra", cause: "auth" });

        // A relaunch resumes: the epic checker keeps its unspent round.
        const second = new FakeHarness({ id: "fake" });
        const relaunched = await makeRuntime(repo, goal, { fake: second });
        second.script(progressChecker(), { when: alphaCheck });
        const resumed = await runDispatch(relaunched, {
          ...noBound,
          iteration: 1,
        });
        expect(resumed.reason).not.toBe("infra");
        const rerun = (await stepRecords(relaunched, PLAN_CHECK_STEP)).filter(
          (record) => record.iteration === 1,
        );
        expect(rerun).toHaveLength(2);
        expect(rerun[1]?.stop?.kind).toBe("done");
        expect(rerun[1]?.outcome?.planCheck?.verdict).toBe("progress");
      } finally {
        cleanupFlowRepo(repo);
      }
    },
    180_000,
  );
});

describe("plan-check PM outage", () => {
  it("waits, reruns the PM rung, and uses its routes", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await betaPlan(runtime);
      await runtime.store.appendRecord(
        scriptMeta(1, "park", { slug: "beta", round: 1, revision: 0 }),
        { ok: true, cause: cause("failed: runner crashed mid-turn") },
      );
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      const sleeps = waitingOutage(runtime);
      const betaPath = path.join(runtime.store.tasksDir, "beta.md");
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "plan progresses",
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
      scriptAuthOutages(harness, whenTurn({ step: "pm" }));
      harness.script(
        (req, ctx) => {
          const current = parseTaskFile(
            fs.readFileSync(betaPath, "utf8"),
            "beta",
          );
          fs.writeFileSync(
            betaPath,
            renderTaskFile({
              ...current,
              revision: 1,
              body: "Amended brief.\nDone when: beta.txt holds beta and a test reads it.",
            }),
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              summary: "amended beta",
              planCheckRoutes: [
                {
                  slug: "beta",
                  action: "continue",
                  reason: "the brief was too vague to retry",
                },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );

      const result = await runPlanCheckRound(runtime, {
        iteration: 1,
        round: 1,
        state,
      });

      expect(result.infra).toBeUndefined();
      expect(result.status).toBe("routed");
      expect(result.continued).toEqual(["beta"]);
      expect(sleeps.length).toBeGreaterThanOrEqual(1);
      const pmTurns = await stepRecords(runtime, "pm");
      expectOutageAttemptsThenDone(pmTurns);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 180_000);
});

describe("plan review outage", () => {
  it("waits, reruns the reviewer, and uses its findings", async () => {
    const {
      result: round,
      sleeps,
      records,
    } = await outageStep({
      when: whenTurn({ step: PLAN_REVIEW_STEP }),
      respond: (req, ctx) => {
        ctx.writeOutcome(reviewed("reviewed", FINDINGS));
        return fakeTurnResult(req);
      },
      repo: { process: { architecture: { reviewers: ["plan-reviewer"] } } },
      prepare: async (runtime) => {
        const plan = goalPlan(runtime.store.goalDir);
        fs.writeFileSync(plan.path, "# Plan\n\n- alpha\n", "utf8");
        fs.writeFileSync(
          path.join(runtime.store.goalDir, "pack.md"),
          "# Pack\n",
          "utf8",
        );
      },
      run: (runtime) => {
        const plan = goalPlan(runtime.store.goalDir);
        return runPlanReview(runtime, {
          iteration: 1,
          packRel: "pack.md",
          plan,
        });
      },
    });

    expect(round.infra).toBeUndefined();
    expect(round.findings).toEqual(FINDINGS);
    expect(round.reviewers).toEqual(["plan-reviewer"]);
    expect(sleeps.length).toBeGreaterThanOrEqual(1);
    const reviews = records.filter(
      (record) => record.step === PLAN_REVIEW_STEP && record.actor === "agent",
    );
    expectOutageAttemptsThenDone(reviews);
  }, 180_000);
});

describe("pack preparer outage", () => {
  it("waits, reruns the preparer, and uses its sections", async () => {
    const {
      result: report,
      sleeps,
      records,
    } = await outageStep({
      when: whenTurn({ step: PACK_PREP_STEP }),
      respond: (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "selected the sections",
            packFullSections: ["codeMap"],
          }),
        );
        return fakeTurnResult(req);
      },
      run: (runtime) =>
        runPackPreparer(runtime, {
          iteration: 2,
          dataRel: "2/context-data.json",
        }),
    });

    expect(report).toEqual({ fullSections: ["codeMap"] });
    expect(sleeps.length).toBeGreaterThanOrEqual(1);
    const preps = records.filter(
      (record) => record.step === PACK_PREP_STEP && record.actor === "agent",
    );
    expectOutageAttemptsThenDone(preps);
  }, 180_000);
});

describe("intent carry outage", () => {
  it("waits, reruns the intent turn, and lands the carry", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const intentPath = path.join(runtime.store.goalDir, "intent.md");
      fs.writeFileSync(
        intentPath,
        "# Goal\n\n## Scope\n\nBuild the thing.\n",
        "utf8",
      );
      const sleeps = waitingOutage(runtime);
      scriptAuthOutages(harness, whenTurn({ step: "intent" }));
      harness.script(
        (req, ctx) => {
          fs.appendFileSync(intentPath, "\nAlso cover exports.\n", "utf8");
          ctx.writeOutcome(outcome({ summary: "carried the steer" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "intent" }) },
      );
      const steer: Steer = {
        id: "steer-1",
        file: "steer-1.md",
        relPath: "mailbox/inbox/steer-1.md",
        text: "also cover exports",
        hash: "hash-1",
        urgent: false,
      };

      const stop = await carryIntentSteers(runtime, {
        iteration: 1,
        steers: [steer],
        routes: new Map([["steer-1", { route: "intent" as const }]]),
        records: [],
      });

      expect(stop).toBeUndefined();
      expect(sleeps.length).toBeGreaterThanOrEqual(1);
      expect(fs.readFileSync(intentPath, "utf8")).toContain(
        "Also cover exports.",
      );
      const intents = await stepRecords(runtime, "intent");
      expectOutageAttemptsThenDone(intents);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 180_000);
});

describe("front outage", () => {
  it("waits, reruns the front turn, and uses its class", async () => {
    const { repo, goalDir, goal } = setupFlowRepo({
      aliases: ALIASES,
      process: {
        ingestion: [{ id: "branch" }, { id: "front" }],
      },
      classYaml: null,
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      // An annotated intent keeps the rerun on the front turn, not triage.
      fs.appendFileSync(path.join(goalDir, "intent.md"), "[[Demo]]\n");
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const sleeps = waitingOutage(runtime);
      scriptAuthOutages(harness, whenTurn({ step: "front" }));
      harness.script(
        (req, ctx) => {
          const pack = path.join(goalDir, contextPackRelPath(1));
          fs.mkdirSync(path.dirname(pack), { recursive: true });
          fs.writeFileSync(pack, "# Front pack\n", "utf8");
          fs.writeFileSync(
            path.join(goalDir, "class.yaml"),
            "class: bigger\n",
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: "classified bigger" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "front" }) },
      );

      const result = await runFront(runtime, {
        iteration: 1,
        state: derive([], [], runtime.configs.process.flows),
      });

      expect(result.action).toBe("boundary");
      expect(sleeps.length).toBeGreaterThanOrEqual(1);
      const fronts = await stepRecords(runtime, "front");
      expectOutageAttemptsThenDone(fronts);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 180_000);
});
