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
import { spikeReportPath } from "../../src/kernel/spike-report-ref.js";
import { TECH_LEAD_STEP } from "../../src/kernel/steps.js";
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
  it("gates waiting follow-ups until tech lead keeps/shrinks them while exempt work runs concurrently", async () => {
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
        task("tech-lead-task", {
          kind: "spike",
          flow: "just-implement",
          source: "plan-check: 1",
        }),
      );

      let releaseTechLead!: () => void;
      const techLeadGate = new Promise<void>((resolve) => {
        releaseTechLead = resolve;
      });
      const startedBeforeTechLead = new Set<string>();
      const seenTechLeadPrompts: string[] = [];
      let shrinkPrompt = "";
      let techLeadReleased = false;
      let techLeadCalls = 0;

      // Explicit (non-fallback) script beats makeRuntime's default techlead fallback.
      harness.script(
        async (req, ctx) => {
          techLeadCalls += 1;
          seenTechLeadPrompts.push(promptWithFolder(req));
          await techLeadGate;
          techLeadReleased = true;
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
        { when: whenTurn({ step: TECH_LEAD_STEP }) },
      );

      harness.script(
        async (req, ctx) => {
          const id = fakeTurnIdentity(req);
          if (!techLeadReleased && id.slug) {
            startedBeforeTechLead.add(id.slug);
            if (
              startedBeforeTechLead.has("repair-task") &&
              startedBeforeTechLead.has("tech-lead-task")
            ) {
              releaseTechLead();
            }
          }
          if (id.slug === "waiting-shrink") {
            shrinkPrompt = promptWithFolder(req);
          }
          const file =
            id.slug === "tech-lead-task"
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
      expect(techLeadCalls).toBe(1);
      expect(startedBeforeTechLead.has("waiting-keep")).toBe(false);
      expect(startedBeforeTechLead.has("waiting-shrink")).toBe(false);
      expect(startedBeforeTechLead.has("repair-task")).toBe(true);
      expect(startedBeforeTechLead.has("tech-lead-task")).toBe(true);
      expect(seenTechLeadPrompts[0]).toContain("waiting-keep");
      expect(seenTechLeadPrompts[0]).toContain("waiting-shrink");
      expect(seenTechLeadPrompts[0]).toContain(riskId);
      expect(shrinkPrompt).toContain("only guard empty payload");

      const records = await runtime.store.listRecords();
      const verdicts = followUpReviewVerdicts(records);
      expect(verdicts.get("waiting-keep")?.action).toBe("keep");
      expect(verdicts.get("waiting-shrink")?.action).toBe("shrink");
      const checkRec = records.find((r) => r.step === TECH_LEAD_STEP);
      expect(checkRec?.followUpReviewSlugs).toEqual([
        "waiting-keep",
        "waiting-shrink",
      ]);
      expect(checkRec?.planCheckOrigin).toBe("follow-up-review");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("starts marked simple upscope, steer, repair, and tech lead tasks immediately with no tech lead turn", async () => {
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
        task("tech-lead-task", {
          kind: "spike",
          flow: "just-implement",
          source: "plan-check: 1",
        }),
      );
      await writeTask(
        runtime,
        task("repair-task", { type: CICD_REPAIR_TYPE, source: "ci-repair" }),
      );

      let techLeadCalls = 0;
      harness.script(
        (req) => {
          techLeadCalls += 1;
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: TECH_LEAD_STEP }) },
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
      expect(techLeadCalls).toBe(0);
      expect(ranSlugs.sort()).toEqual([
        "repair-task",
        "simple-u",
        "steer-task",
        "tech-lead-task",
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

      let techLeadAttempts = 0;
      const techLeadPrompts: string[] = [];
      const omitOmitMe = (
        req: Parameters<typeof fakeTurnResult>[0],
        ctx: { writeOutcome(value: unknown): void },
      ) => {
        techLeadAttempts += 1;
        techLeadPrompts.push(promptWithFolder(req));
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
          when: whenTurn({ step: TECH_LEAD_STEP }),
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
      expect(techLeadAttempts).toBeGreaterThanOrEqual(2);
      expect(techLeadPrompts[1]).toContain("omit-me");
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

  it("after a restart right after not run, starts the released task without re-running the tech lead", async () => {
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
          step: TECH_LEAD_STEP,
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

      let techLeadCalls = 0;
      harness.script(
        (req) => {
          techLeadCalls += 1;
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: TECH_LEAD_STEP }) },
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
      expect(techLeadCalls).toBe(0);
      expect(ranSlugs).toContain("survivor");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
