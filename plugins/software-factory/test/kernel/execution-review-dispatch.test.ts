import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { validateFile } from "../../src/cli/commands/validate.js";
import { recordedConcernId } from "../../src/core/concerns.js";
import { ACCEPTANCE_FILE } from "../../src/kernel/acceptance/facts-io.js";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { derive } from "../../src/kernel/derive.js";
import {
  applyPendingExecutionReview,
  readExecutionReviewFiles,
  storeExecutionReviewFiles,
} from "../../src/kernel/execution-review-apply.js";
import { EXECUTION_REVIEW_ORIGIN } from "../../src/kernel/execution-review-records.js";
import { runExecutionReview } from "../../src/kernel/execution-review-turn.js";
import { reviewFenceAllows } from "../../src/kernel/dispatch-admit.js";
import { updateReviewDue } from "../../src/kernel/dispatch-execution-review.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { waitingFollowUpSlugs } from "../../src/kernel/follow-up-review.js";
import {
  EXECUTION_REVIEW_APPLY_STEP,
  TECH_LEAD_STEP,
} from "../../src/kernel/steps.js";
import { renderTaskFile } from "../../src/kernel/tasks.js";
import type { Outcome, TaskFile } from "../../src/kernel/types.js";
import { deferred, task, waveDispatchState, within } from "./helpers.js";
import { folderOf } from "./launch-folder-helpers.js";
import { writeFileTurn } from "./tech-lead-helpers.js";
import {
  DEFAULT_ALIASES,
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const ALIASES_BASE = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  steward: { harness: "fake", model: "fake-steward" },
  "tech-lead": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
  qa: { harness: "fake", model: "fake-qa" },
};

const REVIEW_CONFIG = {
  at: 1,
  ended: 1,
  parked: 0,
  raised: 0,
  milestone: 0,
  derived: 0,
};

function reviewOutcome(files: string[] = []): Outcome {
  return outcome({
    summary: "reviewed",
    executionReview: {
      decisions: files.map((slug) => ({
        slug,
        decision: "change",
        reason: "reviewed",
      })),
      concerns: [],
      consult: "none",
    },
  });
}

const ALIASES = { ...DEFAULT_ALIASES, ...ALIASES_BASE };

describe("execution review in dispatch", () => {
  const repos: ReturnType<typeof setupFlowRepo>[] = [];
  afterEach(() => {
    for (const repo of repos.splice(0)) cleanupFlowRepo(repo.repo);
  });

  it("fences unstarted work until applied while a CI/CD repair starts, and never overlaps PM or another tech lead", async () => {
    const setup = setupFlowRepo({ aliases: ALIASES });
    repos.push(setup);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(setup.repo, setup.goal, {
      fake: harness,
    });
    runtime.configs.process.executionReview = { ...REVIEW_CONFIG };
    await runtime.store.appendRecord(
      { iteration: 1, slug: "done", step: "merge", round: 1, actor: "script" },
      { ok: true },
    );
    await writeTask(runtime, task("normal"));
    await writeTask(
      runtime,
      task("repair", { type: CICD_REPAIR_TYPE, source: "ci-repair" }),
    );
    const started = deferred();
    const repairStarted = deferred();
    const release = deferred();
    let reviewFinished = false;
    let normalStarted = false;
    let repairDuringReview = false;
    const active: string[] = [];
    let overlap = false;
    const enter = (step: string) => {
      if (active.includes(step) && step !== "implement") overlap = true;
      if (step === TECH_LEAD_STEP && active.includes("pm")) overlap = true;
      if (step === "pm" && active.includes(TECH_LEAD_STEP)) overlap = true;
      active.push(step);
    };
    const leave = (step: string) => {
      const at = active.lastIndexOf(step);
      if (at >= 0) active.splice(at, 1);
    };
    harness.script(
      async (req, ctx) => {
        enter(TECH_LEAD_STEP);
        started.resolve();
        await release.promise;
        reviewFinished = true;
        leave(TECH_LEAD_STEP);
        ctx.writeOutcome(reviewOutcome());
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: TECH_LEAD_STEP }) },
    );
    harness.script(
      (req, ctx) => {
        const id = fakeTurnIdentity(req);
        if (id.step === "review") {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "approved",
              verdict: "approve",
              changeSummary: "approved",
            }),
          );
          return fakeTurnResult(req);
        }
        if (id.slug === "normal") normalStarted = true;
        if (id.slug === "repair") {
          repairDuringReview = !reviewFinished;
          repairStarted.resolve();
        }
        return writeFileTurn(`${id.slug}.txt`, `done ${id.slug}`)(req, ctx);
      },
      { when: whenTurn({ step: "implement" }), fallback: true },
    );

    const running = runDispatch(runtime, { iteration: 1 });
    await within(started.promise, 5000, "review did not start");
    await within(repairStarted.promise, 5000, "repair did not start");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(repairDuringReview).toBe(true);
    expect(normalStarted).toBe(false);
    release.resolve();
    await running;
    expect(normalStarted).toBe(true);
    expect(overlap).toBe(false);
    const applyRecords = (await runtime.store.listRecords()).filter(
      (record) => record.step === EXECUTION_REVIEW_APPLY_STEP,
    );
    expect(applyRecords).toHaveLength(1);

    // The fence predicate itself: unstarted blocked, started and CI/CD repairs allowed.
    const normalTask = (await runtime.store.readTask("normal"))!;
    const repairTask = (await runtime.store.readTask("repair"))!;
    const allowed = (of: TaskFile, started = false) =>
      reviewFenceAllows({ reviewDue: "score 1 of 1", started: new Set() }, of, {
        started,
      });
    expect(allowed(normalTask)).toBe(false);
    expect(allowed(normalTask, true)).toBe(true);
    expect(allowed(repairTask)).toBe(true);
  });

  it("records a failing review as not run after the next leg, releases waiters and the fence, and does not loop", async () => {
    const setup = setupFlowRepo({
      aliases: {
        ...ALIASES,
        "tech-lead": {
          harness: "fake",
          model: "fake-check",
          fallbacks: [{ model: "fake-check-2" }],
        },
      },
    });
    repos.push(setup);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(setup.repo, setup.goal, {
      fake: harness,
    });
    runtime.configs.process.executionReview = { ...REVIEW_CONFIG };
    await runtime.store.appendRecord(
      { iteration: 1, slug: "done", step: "merge", round: 1, actor: "script" },
      { ok: true },
    );
    const id = recordedConcernId({ kind: "risk", text: "needs review" });
    await writeTask(
      runtime,
      task("waiting", {
        flow: "just-implement",
        source: "concern: 1",
        concerns: [id],
      }),
    );
    let techLeadCalls = 0;
    const notRunHandler: Parameters<FakeHarness["script"]>[0] = (req) => {
      harness.script(notRunHandler, {
        when: whenTurn({ step: TECH_LEAD_STEP }),
      });
      techLeadCalls += 1;
      return fakeTurnResult(req, {
        stop: { kind: "refusal", details: "cannot" },
      });
    };
    harness.script(notRunHandler, { when: whenTurn({ step: TECH_LEAD_STEP }) });
    await runDispatch(runtime, { iteration: 1 });
    expect(techLeadCalls).toBe(2);
    const records = await runtime.store.listRecords();
    const review = records.find(
      (record) =>
        record.step === TECH_LEAD_STEP &&
        record.planCheckOrigin === EXECUTION_REVIEW_ORIGIN,
    );
    expect(review).toBeDefined();
    expect(review!.outcome?.executionReview).toBeUndefined();
    expect(review?.followUpReviewSlugs).toEqual(["waiting"]);
    const tasks = await runtime.store.listTasks();
    const state = derive(tasks, records, runtime.configs.process.flows);
    expect(waitingFollowUpSlugs(tasks, records, state).size).toBe(0);
  });

  it("drops an invalid delivered file with a note after reminders while applying the valid one", async () => {
    const setup = setupFlowRepo({ aliases: ALIASES });
    repos.push(setup);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(setup.repo, setup.goal, {
      fake: harness,
    });
    await writeTask(runtime, task("ok", { title: "old" }));
    await writeTask(runtime, task("started", { title: "before" }));
    await runtime.store.appendRecord(
      {
        iteration: 1,
        slug: "started",
        step: "implement",
        round: 1,
        actor: "agent",
      },
      {
        ok: true,
        stop: { kind: "done" },
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "started",
        }),
      },
    );
    await writeTask(runtime, task("base"));
    await writeTask(runtime, task("admitted", { title: "before" }));
    let techLeadCalls = 0;
    const selfChecks: string[] = [];
    const reviewHandler: Parameters<FakeHarness["script"]>[0] = async (
      req,
      ctx,
    ) => {
      harness.script(reviewHandler, {
        when: whenTurn({ step: TECH_LEAD_STEP }),
      });
      techLeadCalls += 1;
      const step = path.join(folderOf(req.prompt), "steps", TECH_LEAD_STEP);
      const queue = path.join(step, "tasks");
      fs.mkdirSync(queue, { recursive: true });
      fs.writeFileSync(
        path.join(queue, "ok.md"),
        renderTaskFile(task("ok", { title: "new", deps: ["base"] })),
        "utf8",
      );
      const { findings } = await validateFile(path.join(queue, "ok.md"), {
        acceptance: path.join(step, ACCEPTANCE_FILE),
      });
      if (techLeadCalls === 1) selfChecks.push(...findings);
      fs.writeFileSync(
        path.join(queue, "started.md"),
        renderTaskFile(task("started", { title: "tampered" })),
        "utf8",
      );
      fs.writeFileSync(
        path.join(queue, "admitted.md"),
        renderTaskFile(task("admitted", { title: "tampered" })),
        "utf8",
      );
      ctx.writeOutcome(reviewOutcome(["ok", "started", "admitted"]));
      return fakeTurnResult(req);
    };
    harness.script(reviewHandler, { when: whenTurn({ step: TECH_LEAD_STEP }) });
    const turn = await runExecutionReview(runtime, {
      iteration: 1,
      cwd: runtime.paths.goalCheckout,
      running: new Set(["admitted"]),
    });
    expect(turn.outcome?.status).toBe("done");
    expect(techLeadCalls).toBe(2);
    // His own check of one file sees the live task it builds on.
    expect(selfChecks).toEqual([]);
    expect(turn.outcome?.executionReview?.decisions.map((d) => d.slug)).toEqual(
      ["ok"],
    );
    const repairs = turn.record.repairFindings?.join("\n");
    expect(repairs).toContain('task "started" has started');
    expect(repairs).toContain('task "admitted" has started');
    expect(turn.record.advisories?.join("\n")).toContain("dropped:");
    expect((await runtime.store.readTask("ok"))?.title).toBe("old");
    expect((await runtime.store.readTask("started"))?.title).toBe("before");
    const files = readExecutionReviewFiles(runtime, turn.record);
    expect([...files.keys()]).toEqual(["ok"]);
    const sealed = path.join(
      runtime.store.records.dir(turn.record),
      "outcome",
      "execution-review",
      "ok.md",
    );
    expect(fs.statSync(sealed).mode & 0o777).toBe(0o444);
    expect(await applyPendingExecutionReview(runtime)).toBe(true);
    expect((await runtime.store.readTask("ok"))?.title).toBe("new");
    expect((await runtime.store.readTask("started"))?.title).toBe("before");
  });

  it("calls him when all other ready work is gated, not while some could start", async () => {
    const setup = setupFlowRepo({ aliases: ALIASES });
    repos.push(setup);
    const runtime = await makeRuntime(setup.repo, setup.goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
    const gate = recordedConcernId({ kind: "risk", text: "ci is red" });
    const tasks = [
      task("fix", { source: "concern: 1", concerns: [gate] }),
      task("dev", { type: "development" }),
    ];
    for (const item of tasks) await writeTask(runtime, item);
    const state = waveDispatchState(runtime);
    const called = (...gates: string[]) => {
      updateReviewDue(
        state,
        {
          snapshot: derive(tasks, [], runtime.configs.process.flows),
          tasks,
          recordsBefore: [],
        },
        {
          slugs: new Map(),
          gates: new Set(gates),
          followUps: new Set(["fix"]),
        },
      );
      return state.reviewDue;
    };
    expect(called()).toBeUndefined();
    expect(called(gate)).toContain("fix");
  });

  it("applies a sealed accepted review on the next pass once, and a review is no plan-check round", async () => {
    const setup = setupFlowRepo({ aliases: ALIASES });
    repos.push(setup);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(setup.repo, setup.goal, {
      fake: harness,
    });
    const review = await runtime.store.appendRecord(
      {
        iteration: 1,
        step: TECH_LEAD_STEP,
        round: 1,
        actor: "agent",
        planCheckOrigin: EXECUTION_REVIEW_ORIGIN,
      },
      { ok: true, stop: { kind: "done" }, outcome: reviewOutcome() },
    );
    await storeExecutionReviewFiles(
      runtime,
      review,
      new Map([
        [
          "new-task",
          renderTaskFile(
            task("new-task", { source: "tech-lead: 1", deps: ["missing-dep"] }),
          ),
        ],
      ]),
    );
    await runDispatch(runtime, { iteration: 1 });
    expect((await runtime.store.readTask("new-task"))?.source).toBe(
      "tech-lead: 1",
    );
    const applyRecords = (await runtime.store.listRecords()).filter(
      (record) => record.step === EXECUTION_REVIEW_APPLY_STEP,
    );
    expect(applyRecords).toHaveLength(1);
    await runDispatch(runtime, { iteration: 1 });
    expect(
      (await runtime.store.listRecords()).filter(
        (record) => record.step === EXECUTION_REVIEW_APPLY_STEP,
      ),
    ).toHaveLength(1);
    // The execution review record is not a plan-check round.
    const { planChecksSinceConsult } = await import(
      "../../src/kernel/tech-lead.js"
    );
    expect(planChecksSinceConsult(await runtime.store.listRecords())).toEqual(
      [],
    );
  });
});
