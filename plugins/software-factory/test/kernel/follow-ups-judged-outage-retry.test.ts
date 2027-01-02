import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import {
  checksSinceConsultRouted,
  planCheckRouted,
} from "../../src/kernel/boundary-checker.js";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { followUpReviewVerdicts } from "../../src/kernel/follow-up-review.js";
import {
  consultGate,
  latestPlanCheck,
  planChecksSinceConsult,
} from "../../src/kernel/plan-check.js";
import { validatePlanCheck } from "../../src/kernel/plan-check-outcome.js";
import { amendsUsed } from "../../src/kernel/pm/validation.js";
import { stepRecordSchema } from "../../src/kernel/record-schema.js";
import { planCheckSummonsArchitect } from "../../src/kernel/resume.js";
import { spikeReportPath } from "../../src/kernel/spike-report-ref.js";
import {
  PLAN_CHECK_ROUTES_STEP,
  PLAN_CHECK_STEP,
} from "../../src/kernel/steps.js";
import {
  addFollowUp,
  FOLLOW_UP_ALIASES as ALIASES,
  seedConcern,
} from "./follow-ups-judged-helpers.js";
import { rec, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { writeFileTurn } from "./plan-check-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("follow-ups judged in dispatch: outage retry", () => {
  it("keeps waiting follow-ups held between an outage leg and retry leg and applies the retry verdict", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: ALIASES,
      onInfra: "wait-and-retry",
    });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      const dropRiskId = await seedConcern(
        runtime,
        "seed",
        "risk",
        "outage-retry drop",
      );
      const shrinkRiskId = await seedConcern(
        runtime,
        "seed",
        "risk",
        "outage-retry shrink",
      );
      await addFollowUp(runtime, "retry-drop", dropRiskId);
      await addFollowUp(runtime, "retry-shrink", shrinkRiskId);
      await writeTask(
        runtime,
        task("after-retry-drop", {
          flow: "just-implement",
          source: "plan",
          deps: ["retry-drop"],
        }),
      );
      await writeTask(
        runtime,
        task("exempt-concurrent", {
          kind: "spike",
          flow: "just-implement",
          source: "steer: s1",
        }),
      );

      let leg1Ended!: () => void;
      const leg1EndedPromise = new Promise<void>((resolve) => {
        leg1Ended = resolve;
      });
      let releaseRetrySleep!: () => void;
      const retrySleepGate = new Promise<void>((resolve) => {
        releaseRetrySleep = resolve;
      });
      let checkerLeg = 0;
      let retryLegCompleted = false;
      const startedBeforeRetry = new Set<string>();
      let shrinkPrompt = "";

      runtime.sleep = async () => {
        leg1Ended();
        await retrySleepGate;
      };

      harness.script(
        (req) => {
          checkerLeg += 1;
          return {
            ...fakeTurnResult(req),
            stop: {
              kind: "infra",
              cause: "network",
              details: "transient outage",
            },
          };
        },
        { when: whenTurn({ step: PLAN_CHECK_STEP }) },
      );
      harness.script(
        (req, ctx) => {
          checkerLeg += 1;
          retryLegCompleted = true;
          ctx.writeOutcome(
            outcome({
              planCheck: {
                verdict: "progress",
                evidence: [],
                followUps: [],
                concerns: [],
                followUpReviews: [
                  {
                    slug: "retry-drop",
                    action: "drop",
                    reason: "covered on retry",
                  },
                  {
                    slug: "retry-shrink",
                    action: "shrink",
                    reason: "only clamp timeout",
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
        async (req, ctx) => {
          const id = fakeTurnIdentity(req);
          if (id.slug === "exempt-concurrent") {
            // Finish after leg 1 ends so dispatch re-reads records during the retry pause.
            await leg1EndedPromise;
            const file = spikeReportPath(id.slug);
            fs.mkdirSync(path.dirname(path.join(req.cwd, file)), {
              recursive: true,
            });
            setTimeout(() => releaseRetrySleep(), 50);
            return writeFileTurn(file, "done exempt")(req, ctx);
          }
          if (!retryLegCompleted && id.slug) {
            startedBeforeRetry.add(id.slug);
          }
          if (id.slug === "retry-shrink") {
            shrinkPrompt = promptWithFolder(req);
          }
          return writeFileTurn(`${id.slug}.txt`, `done ${id.slug}`)(req, ctx);
        },
        { when: whenTurn({ step: "implement" }), fallback: true },
      );

      const res = await runDispatch(runtime, { iteration: 1 });
      expect(res).toMatchObject({ reason: "boundary" });
      expect(checkerLeg).toBe(2);
      expect(startedBeforeRetry.has("retry-drop")).toBe(false);
      expect(startedBeforeRetry.has("retry-shrink")).toBe(false);
      expect(shrinkPrompt).toContain("only clamp timeout");

      const tasks = await runtime.store.listTasks();
      const records = await runtime.store.listRecords();
      const state = derive(tasks, records);
      expect(state.tasks["retry-drop"]?.status).toBe("finished");
      expect(state.tasks["after-retry-drop"]?.status).toBe("merged");
      expect(state.tasks["retry-shrink"]?.status).toBe("merged");
      const { dispositions } = deriveConcerns(records, { tasks });
      expect(dispositions.get(dropRiskId)?.kind).toBe("dismissed");

      const checkRecs = records
        .filter((r) => r.step === PLAN_CHECK_STEP)
        .sort((a, b) => a.seq - b.seq);
      expect(checkRecs).toHaveLength(2);
      const verdicts = followUpReviewVerdicts(records);
      expect(verdicts.get("retry-drop")).toEqual({
        action: "drop",
        reason: "covered on retry",
        seq: checkRecs[1]!.seq,
      });
      expect(verdicts.get("retry-shrink")).toEqual({
        action: "shrink",
        reason: "only clamp timeout",
        seq: checkRecs[1]!.seq,
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("follow-up-review origin isolation from boundary routing and evidence", () => {
  it("ignores follow-up-review followUps and verdicts in routing, consult gate, resume, evidence, and amend tracking", () => {
    const plan = "# Plan\n\n## m1 — Milestone one\n\n- alpha — base task\n";
    const boundaryCheck = rec(1, {
      actor: "agent",
      step: PLAN_CHECK_STEP,
      planCheckOrigin: "wave-end",
      endedAt: "2026-12-31T10:00:00Z",
      outcome: outcome({
        planCheck: {
          verdict: "progress",
          evidence: [{ item: "alpha", status: "done", evidence: "ok" }],
          followUps: [
            { kind: "amend", slug: "alpha", reason: "tighten error check" },
          ],
          concerns: [],
        },
      }),
    });
    const followUpReview = rec(2, {
      actor: "agent",
      step: PLAN_CHECK_STEP,
      planCheckOrigin: "follow-up-review",
      followUpReviewSlugs: ["f-a"],
      endedAt: "2026-12-31T10:01:00Z",
      outcome: outcome({
        planCheck: {
          verdict: "progress",
          evidence: [
            { item: "alpha", status: "missing", evidence: "mid-iter review" },
          ],
          followUps: [
            {
              kind: "new",
              slug: "extra-gap",
              milestone: "m1",
              reason: "stays broken without guard",
            },
          ],
          concerns: [],
          followUpReviews: [
            { slug: "f-a", action: "keep", reason: "real defect" },
          ],
        },
      }),
    });
    const boundaryRoutes = rec(3, {
      actor: "script",
      step: PLAN_CHECK_ROUTES_STEP,
      endedAt: "2026-12-31T10:02:00Z",
      ok: true,
      outcome: outcome({
        planCheckRoutes: [{ slug: "alpha", action: "continue" }],
      }),
    });

    expect(stepRecordSchema.safeParse(followUpReview).success).toBe(true);
    expect(
      validatePlanCheck(
        [plan],
        followUpReview.outcome!,
        undefined,
        new Set(["alpha"]),
        new Set(["f-a"]),
      ),
    ).toEqual([
      'follow-up review reports follow-up "extra-gap"; follow-up reviews report no followUps',
    ]);

    const records = [boundaryCheck, followUpReview, boundaryRoutes];
    expect(planCheckRouted(records, followUpReview)).toBe(false);
    expect(checksSinceConsultRouted(records)).toBe(false);
    expect(latestPlanCheck(records)).toMatchObject({
      verdict: "progress",
      evidence: [{ item: "alpha", status: "done", evidence: "ok" }],
    });
    expect(planCheckSummonsArchitect(records, 1)).toBe(false);
    expect(amendsUsed(records, 1).get("alpha")).toBe(1);

    const followUpArchitect = rec(4, {
      actor: "agent",
      step: PLAN_CHECK_STEP,
      planCheckOrigin: "follow-up-review",
      followUpReviewSlugs: ["f-b"],
      endedAt: "2026-12-31T10:03:00Z",
      outcome: outcome({
        planCheck: {
          verdict: "architect",
          evidence: [],
          followUps: [],
          concerns: [],
          followUpReviews: [
            { slug: "f-b", action: "keep", reason: "real defect" },
          ],
        },
      }),
    });
    const followUpOutage = rec(5, {
      actor: "agent",
      step: PLAN_CHECK_STEP,
      planCheckOrigin: "follow-up-review",
      followUpReviewSlugs: ["f-c"],
      endedAt: "2026-12-31T10:04:00Z",
      stop: { kind: "infra", cause: "network", details: "connection reset" },
    });
    const withArchitectAndOutage = [
      boundaryCheck,
      followUpReview,
      boundaryRoutes,
      followUpArchitect,
      followUpOutage,
    ];
    expect(planCheckRouted(withArchitectAndOutage, followUpArchitect)).toBe(
      false,
    );
    expect(checksSinceConsultRouted(withArchitectAndOutage)).toBe(false);
    expect(
      consultGate({
        plan: true,
        records: withArchitectAndOutage,
        bound: 2,
      }),
    ).toBe("check");
    expect(planCheckSummonsArchitect(withArchitectAndOutage, 1)).toBe(false);
    expect(latestPlanCheck(withArchitectAndOutage)).toMatchObject({
      verdict: "progress",
      evidence: [{ item: "alpha", status: "done", evidence: "ok" }],
    });

    // A boundary architect verdict is not masked by a later follow-up-review progress record.
    const boundaryArchitect = rec(6, {
      actor: "agent",
      step: PLAN_CHECK_STEP,
      planCheckOrigin: "wave-end",
      endedAt: "2026-12-31T10:05:00Z",
      outcome: outcome({
        planCheck: {
          verdict: "architect",
          evidence: [],
          followUps: [],
          concerns: [],
        },
      }),
    });
    const laterProgressReview = rec(7, {
      actor: "agent",
      step: PLAN_CHECK_STEP,
      planCheckOrigin: "follow-up-review",
      followUpReviewSlugs: ["f-d"],
      endedAt: "2026-12-31T10:06:00Z",
      outcome: outcome({
        planCheck: {
          verdict: "progress",
          evidence: [],
          followUps: [],
          concerns: [],
          followUpReviews: [
            { slug: "f-d", action: "drop", reason: "unneeded" },
          ],
        },
      }),
    });
    expect(
      planCheckSummonsArchitect([boundaryArchitect, laterProgressReview], 1),
    ).toBe(true);
    expect(
      latestPlanCheck([boundaryArchitect, laterProgressReview]),
    ).toMatchObject({
      verdict: "architect",
    });
  });
});

describe("follow-ups reported by a background review: rejected", () => {
  it("fails a follow-up-review report that keeps reporting followUps and releases waiting tasks as not run", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      await runtime.store.plans.write(
        { kind: "goal" },
        "# Plan\n\n## m1 — Milestone one\n\n- alpha — base task\n",
      );
      const riskId = await seedConcern(
        runtime,
        "seed",
        "risk",
        "background review waiting",
      );
      await addFollowUp(runtime, "waiting", riskId);

      let checkerCalls = 0;
      for (let i = 0; i < 4; i++) {
        harness.script(
          (req, ctx) => {
            checkerCalls += 1;
            ctx.writeOutcome(
              outcome({
                planCheck: {
                  verdict: "progress",
                  evidence: [],
                  followUps: [
                    {
                      kind: "new",
                      slug: "extra-gap",
                      milestone: "m1",
                      reason: "stays broken",
                    },
                  ],
                  concerns: [],
                  followUpReviews: [
                    { slug: "waiting", action: "keep", reason: "real defect" },
                  ],
                },
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: PLAN_CHECK_STEP }) },
        );
      }

      const ranSlugs = new Set<string>();
      harness.script(
        (req, ctx) => {
          const id = fakeTurnIdentity(req);
          if (id.slug) {
            ranSlugs.add(id.slug);
          }
          return writeFileTurn(`${id.slug}.txt`, `done ${id.slug}`)(req, ctx);
        },
        { when: whenTurn({ step: "implement" }), fallback: true },
      );

      const res = await runDispatch(runtime, { iteration: 1 });
      expect(res).toMatchObject({ reason: "boundary" });
      expect(checkerCalls).toBeGreaterThanOrEqual(2);
      expect(ranSlugs.has("waiting")).toBe(true);

      const tasks = await runtime.store.listTasks();
      const slugs = tasks.map((t) => t.slug);
      expect(slugs).toContain("waiting");
      expect(slugs).not.toContain("extra-gap");

      const records = await runtime.store.listRecords();
      expect(followUpReviewVerdicts(records).get("waiting")?.action).toBe(
        "not-run",
      );
      expect(planChecksSinceConsult(records)).toEqual([]);
      expect(
        records.filter((r) => r.step === PLAN_CHECK_ROUTES_STEP),
      ).toHaveLength(0);
      expect(
        records.filter((r) => r.outcome?.planCheck?.verdict === "architect"),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
