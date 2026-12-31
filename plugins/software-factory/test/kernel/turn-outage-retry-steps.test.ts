/**
 * Every remaining orchestration step against a fake outage: the step waits
 * (the recorded infra sleep), reruns the same turn, and uses the rerun's
 * result. An exhausted outage propagates as the step's infra stop; the
 * step's first attempt keeps its infra record, never a done outcome.
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { runFront } from "../../src/kernel/front.js";
import { carryIntentSteers } from "../../src/kernel/intent.js";
import type { Steer } from "../../src/kernel/mailbox.js";
import { PACK_PREP_STEP, runPackPreparer } from "../../src/kernel/pack-prep.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { runPlanCheckRound } from "../../src/kernel/plan-check-round.js";
import { goalPlan } from "../../src/kernel/plan-file.js";
import { latestPlanReview } from "../../src/kernel/plan-review-latest.js";
import {
  PLAN_REVIEW_STEP,
  runPlanReview,
} from "../../src/kernel/plan-review.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { writeIterationSummary } from "../../src/kernel/summary.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import { cause } from "./helpers.js";
import { FINDINGS, reviewed } from "./plan-review-fixtures.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import {
  ALIASES,
  betaPlan,
  expectOutageAttemptsThenDone,
  outageStep,
  scriptAuthOutages,
  stepRecords,
  waitingOutage,
} from "./turn-outage-retry-helpers.js";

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
  });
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
  });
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
  });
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
  });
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
  });
});

describe("plan review all legs down", () => {
  it("ends as not run, reaches the PM, and shows the step in the summary", async () => {
    const planReviewer = {
      harness: "fake",
      model: "fake-plan-review",
      fallbacks: [{ model: "fake-plan-review-b" }],
    };
    const { repo, goal } = setupFlowRepo({
      aliases: { ...ALIASES, "plan-reviewer": planReviewer },
      onInfra: "stop",
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req) =>
          fakeTurnResult(req, {
            stop: { kind: "infra", cause: "auth", details: "token outage" },
          }),
        { when: whenTurn({ step: PLAN_REVIEW_STEP }), fallback: true },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n\n- alpha\n", "utf8");
      harness.script(
        (req, ctx) => {
          fs.appendFileSync(planPath, "\n## beta\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "planned", decision: "continue" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );

      const boundary = await runBoundary(runtime, { relaunch: false });

      expect(boundary.decision).toBe("continue");
      expect(boundary.stop).toBeUndefined();
      const records = await runtime.store.listRecords();
      expect(
        records.some(
          (record) => record.step === "pm" && record.actor === "agent",
        ),
      ).toBe(true);
      expect(
        harness.calls
          .filter((call) => whenTurn({ step: PLAN_REVIEW_STEP })(call))
          .map((call) => call.model.id),
      ).toEqual(
        expect.arrayContaining(["fake-plan-review", "fake-plan-review-b"]),
      );
      expect(latestPlanReview(records)?.notRun?.[0]).toContain("not run");
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      await writeIterationSummary(runtime.store, {
        iteration: boundary.iteration,
        state,
        records,
        decision: boundary.decision,
      });
      const summary = fs.readFileSync(
        path.join(runtime.store.goalDir, "iterations/1/summary.md"),
        "utf8",
      );
      expect(summary).toContain("planreview: not run:");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("custom review step outage", () => {
  it("records the step as not run, reaches the PM, and shows it in the summary", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: ALIASES,
      onInfra: "stop",
      process: {
        architecture: {
          flows: [
            {
              when: ["initial"],
              steps: [
                { id: "codereview", prompt: "review-code", alias: "reviewer" },
                { id: "architect" },
                { id: "planreview" },
                { id: "pm" },
              ],
            },
          ],
        },
      },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req) =>
          fakeTurnResult(req, {
            stop: { kind: "infra", cause: "quota" },
          }),
        { when: whenTurn({ step: "codereview" }), fallback: true },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n\n- alpha\n", "utf8");
      harness.script(
        (req, ctx) => {
          fs.appendFileSync(planPath, "\n## beta\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "planned", decision: "continue" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );

      const boundary = await runBoundary(runtime, { relaunch: false });

      expect(boundary.decision).toBe("continue");
      expect(boundary.stop).toBeUndefined();
      const records = await runtime.store.listRecords();
      expect(
        records.some(
          (record) => record.step === "pm" && record.actor === "agent",
        ),
      ).toBe(true);
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      await writeIterationSummary(runtime.store, {
        iteration: boundary.iteration,
        state,
        records,
        decision: boundary.decision,
      });
      const summary = fs.readFileSync(
        path.join(runtime.store.goalDir, "iterations/1/summary.md"),
        "utf8",
      );
      expect(summary).toContain("codereview: not run:");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
