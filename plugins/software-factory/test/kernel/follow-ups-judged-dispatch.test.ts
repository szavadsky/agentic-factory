import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { followUpReviewVerdicts } from "../../src/kernel/follow-up-review.js";
import { planChecksSinceConsult } from "../../src/kernel/plan-check.js";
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
import { task } from "./helpers.js";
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

function scriptApproveReview(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "approved",
          verdict: "approve",
          changeSummary: "approved",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "review" }), fallback: true },
  );
}

describe("follow-ups judged in dispatch: gating and exempt tasks", () => {
  it("gates waiting follow-ups until checker keeps/shrinks them while exempt work runs concurrently", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      const riskId = await seedConcern(runtime, "seed", "risk", "retry bug");
      await addFollowUp(runtime, "waiting-keep", riskId);
      await addFollowUp(runtime, "waiting-shrink", riskId);
      await writeTask(
        runtime,
        task("repair-task", { type: CICD_REPAIR_TYPE, source: "ci-repair" }),
      );
      await writeTask(
        runtime,
        task("checker-task", {
          kind: "spike",
          flow: "just-implement",
          source: "plan-check: 1",
        }),
      );

      let releaseChecker!: () => void;
      const checkerGate = new Promise<void>((resolve) => {
        releaseChecker = resolve;
      });
      const startedBeforeChecker = new Set<string>();
      const seenCheckerPrompts: string[] = [];
      let shrinkPrompt = "";
      let checkerReleased = false;
      let checkerCalls = 0;

      // Explicit (non-fallback) script beats makeRuntime's default plancheck fallback.
      harness.script(
        async (req, ctx) => {
          checkerCalls += 1;
          seenCheckerPrompts.push(promptWithFolder(req));
          await checkerGate;
          checkerReleased = true;
          ctx.writeOutcome(
            outcome({
              planCheck: {
                verdict: "progress",
                evidence: [],
                followUps: [],
                concerns: [],
                followUpReviews: [
                  {
                    slug: "waiting-keep",
                    action: "keep",
                    reason: "retry drops writes",
                  },
                  {
                    slug: "waiting-shrink",
                    action: "shrink",
                    reason: "only guard empty payload",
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
          if (!checkerReleased && id.slug) {
            startedBeforeChecker.add(id.slug);
            if (
              startedBeforeChecker.has("repair-task") &&
              startedBeforeChecker.has("checker-task")
            ) {
              releaseChecker();
            }
          }
          if (id.slug === "waiting-shrink") {
            shrinkPrompt = promptWithFolder(req);
          }
          const file =
            id.slug === "checker-task"
              ? spikeReportPath(id.slug)
              : `${id.slug}.txt`;
          fs.mkdirSync(path.dirname(path.join(req.cwd, file)), {
            recursive: true,
          });
          return writeFileTurn(file, `done ${id.slug}`)(req, ctx);
        },
        { when: whenTurn({ step: "implement" }), fallback: true },
      );
      scriptApproveReview(harness);

      const res = await runDispatch(runtime, { iteration: 1 });
      expect(res).toMatchObject({ reason: "boundary" });
      expect(checkerCalls).toBe(1);
      expect(startedBeforeChecker.has("waiting-keep")).toBe(false);
      expect(startedBeforeChecker.has("waiting-shrink")).toBe(false);
      expect(startedBeforeChecker.has("repair-task")).toBe(true);
      expect(startedBeforeChecker.has("checker-task")).toBe(true);
      expect(seenCheckerPrompts[0]).toContain("waiting-keep");
      expect(seenCheckerPrompts[0]).toContain("waiting-shrink");
      expect(seenCheckerPrompts[0]).toContain(riskId);
      expect(shrinkPrompt).toContain("only guard empty payload");

      const records = await runtime.store.listRecords();
      const verdicts = followUpReviewVerdicts(records);
      expect(verdicts.get("waiting-keep")?.action).toBe("keep");
      expect(verdicts.get("waiting-shrink")?.action).toBe("shrink");
      const checkRec = records.find((r) => r.step === PLAN_CHECK_STEP);
      expect(checkRec?.followUpReviewSlugs).toEqual([
        "waiting-keep",
        "waiting-shrink",
      ]);
      expect(checkRec?.planCheckOrigin).toBe("follow-up-review");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("starts marked simple upscope, steer, repair, and checker tasks immediately with no checker turn", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      const upscopeId = await seedConcern(
        runtime,
        "seed",
        "upscope",
        "small helper",
      );
      await addFollowUp(runtime, "simple-u", upscopeId, {
        kind: "spike",
        simpleUpscope: true,
      });
      await writeTask(
        runtime,
        task("steer-task", {
          kind: "spike",
          flow: "just-implement",
          source: "steer: s1",
        }),
      );
      await writeTask(
        runtime,
        task("checker-task", {
          kind: "spike",
          flow: "just-implement",
          source: "plan-check: 1",
        }),
      );
      await writeTask(
        runtime,
        task("repair-task", { type: CICD_REPAIR_TYPE, source: "ci-repair" }),
      );

      let checkerCalls = 0;
      harness.script(
        (req) => {
          checkerCalls += 1;
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: PLAN_CHECK_STEP }) },
      );

      const ranSlugs: string[] = [];
      harness.script(
        (req, ctx) => {
          const id = fakeTurnIdentity(req);
          if (id.slug) ranSlugs.push(id.slug);
          const file =
            id.slug === "repair-task"
              ? `${id.slug}.txt`
              : spikeReportPath(id.slug ?? "unknown");
          fs.mkdirSync(path.dirname(path.join(req.cwd, file)), {
            recursive: true,
          });
          return writeFileTurn(file, `done ${id.slug}`)(req, ctx);
        },
        { when: whenTurn({ step: "implement" }), fallback: true },
      );
      scriptApproveReview(harness);

      const res = await runDispatch(runtime, { iteration: 1 });
      expect(res).toMatchObject({ reason: "boundary" });
      expect(checkerCalls).toBe(0);
      expect(ranSlugs.sort()).toEqual([
        "checker-task",
        "repair-task",
        "simple-u",
        "steer-task",
      ]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("follow-ups judged in dispatch: drop, omission, and restart", () => {
  it("drops a task, dismisses its concern, frees its dependent, and counts omitted slug as not run after reminder", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      const dropRiskId = await seedConcern(
        runtime,
        "seed",
        "risk",
        "unneeded refactor",
      );
      const omitRiskId = await seedConcern(
        runtime,
        "seed",
        "risk",
        "omitted follow-up risk",
      );
      await addFollowUp(runtime, "drop-me", dropRiskId);
      await addFollowUp(runtime, "omit-me", omitRiskId);
      await writeTask(
        runtime,
        task("after-drop", {
          flow: "just-implement",
          source: "plan",
          deps: ["drop-me"],
        }),
      );

      let checkerAttempts = 0;
      const checkerPrompts: string[] = [];
      const omitOmitMe = (
        req: Parameters<typeof fakeTurnResult>[0],
        ctx: { writeOutcome(value: unknown): void },
      ) => {
        checkerAttempts += 1;
        checkerPrompts.push(promptWithFolder(req));
        ctx.writeOutcome(
          outcome({
            planCheck: {
              verdict: "progress",
              evidence: [],
              followUps: [],
              concerns: [],
              followUpReviews: [
                {
                  slug: "drop-me",
                  action: "drop",
                  reason: "nothing stays broken",
                },
              ],
            },
          }),
        );
        return fakeTurnResult(req);
      };
      for (let i = 0; i < 4; i++) {
        harness.script(omitOmitMe, {
          when: whenTurn({ step: PLAN_CHECK_STEP }),
        });
      }

      const ranSlugs: string[] = [];
      harness.script(
        (req, ctx) => {
          const id = fakeTurnIdentity(req);
          if (id.slug) ranSlugs.push(id.slug);
          return writeFileTurn(`${id.slug}.txt`, `done ${id.slug}`)(req, ctx);
        },
        { when: whenTurn({ step: "implement" }), fallback: true },
      );

      const res = await runDispatch(runtime, { iteration: 1 });
      expect(res).toMatchObject({ reason: "boundary" });
      expect(checkerAttempts).toBeGreaterThanOrEqual(2);
      expect(checkerPrompts[1]).toContain("omit-me");
      expect(ranSlugs).not.toContain("drop-me");
      expect(ranSlugs).toContain("after-drop");
      expect(ranSlugs).toContain("omit-me");

      const tasks = await runtime.store.listTasks();
      const records = await runtime.store.listRecords();
      const state = derive(tasks, records);
      expect(state.tasks["drop-me"]?.status).toBe("finished");
      expect(state.tasks["after-drop"]?.status).toBe("merged");
      expect(state.tasks["omit-me"]?.status).toBe("merged");
      const { dispositions } = deriveConcerns(records, { tasks });
      expect(dispositions.get(dropRiskId)?.kind).toBe("dismissed");
      expect(followUpReviewVerdicts(records).get("omit-me")?.action).toBe(
        "not-run",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("after a restart right after not run, starts the released task without re-running the checker", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      const riskId = await seedConcern(
        runtime,
        "seed",
        "risk",
        "outage survival",
      );
      await writeTask(
        runtime,
        task("survivor", {
          flow: "just-implement",
          source: "concern: 1",
          milestone: "m1",
          concerns: [riskId],
        }),
      );
      await runtime.store.appendRecord(
        {
          iteration: 1,
          step: PLAN_CHECK_STEP,
          round: 1,
          actor: "agent",
          planCheckOrigin: "follow-up-review",
          followUpReviewSlugs: ["survivor"],
        },
        {
          ok: true,
          stop: { kind: "infra", cause: "network", details: "outage" },
        },
      );

      let checkerCalls = 0;
      harness.script(
        (req) => {
          checkerCalls += 1;
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: PLAN_CHECK_STEP }) },
      );

      const ranSlugs: string[] = [];
      harness.script(
        (req, ctx) => {
          const id = fakeTurnIdentity(req);
          if (id.slug) ranSlugs.push(id.slug);
          return writeFileTurn(`${id.slug}.txt`, `done ${id.slug}`)(req, ctx);
        },
        { when: whenTurn({ step: "implement" }), fallback: true },
      );

      const res = await runDispatch(runtime, { iteration: 1 });
      expect(res).toMatchObject({ reason: "boundary" });
      expect(checkerCalls).toBe(0);
      expect(ranSlugs).toContain("survivor");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("follow-ups judged in dispatch: follow-up-review followUps rejection", () => {
  it("rejects followUps from a follow-up-review turn and keeps the reviewed verdict after repair", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      await runtime.store.plans.write(
        { kind: "goal" },
        "# Plan\n\n## m1 — Milestone one\n\n- alpha — base task\n",
      );
      const riskId = await seedConcern(runtime, "seed", "risk", "real bug");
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
                  followUps:
                    checkerCalls === 1
                      ? [
                          {
                            kind: "new",
                            slug: "extra-gap",
                            milestone: "m1",
                            reason: "stays broken",
                          },
                        ]
                      : [],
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

      const ranSlugs: string[] = [];
      harness.script(
        (req, ctx) => {
          const id = fakeTurnIdentity(req);
          if (id.slug) ranSlugs.push(id.slug);
          return writeFileTurn(`${id.slug}.txt`, `done ${id.slug}`)(req, ctx);
        },
        { when: whenTurn({ step: "implement" }), fallback: true },
      );

      const res = await runDispatch(runtime, { iteration: 1 });
      expect(res).toMatchObject({ reason: "boundary" });
      expect(checkerCalls).toBeGreaterThanOrEqual(2);
      expect(ranSlugs).toContain("waiting");
      expect(ranSlugs).not.toContain("extra-gap");

      const tasks = await runtime.store.listTasks();
      expect(tasks.map((t) => t.slug)).not.toContain("extra-gap");
      const records = await runtime.store.listRecords();
      expect(followUpReviewVerdicts(records).get("waiting")?.action).toBe(
        "keep",
      );
      expect(planChecksSinceConsult(records)).toEqual([]);
      expect(records.some((r) => r.step === PLAN_CHECK_ROUTES_STEP)).toBe(
        false,
      );
      expect(records.some((r) => r.step === "architect")).toBe(false);
      const lastCheck = records
        .filter((r) => r.step === PLAN_CHECK_STEP)
        .at(-1);
      expect(lastCheck?.outcome?.planCheck?.followUps).toEqual([]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
