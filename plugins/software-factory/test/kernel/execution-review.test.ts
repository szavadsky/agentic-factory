import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import { derive } from "../../src/kernel/derive.js";
import { executionReviewBrief } from "../../src/kernel/execution-review-brief.js";
import { followUpReviewVerdicts } from "../../src/kernel/follow-up-review.js";
import {
  executionReviewDue,
  executionReviewFence,
  type ExecutionReviewDueInput,
} from "../../src/kernel/execution-review-due.js";
import {
  applyPendingExecutionReview,
  readExecutionReviewFiles,
  storeExecutionReviewFiles,
} from "../../src/kernel/execution-review-apply.js";
import {
  acceptedExecutionReviewOutcome,
  resolveExecutionReview,
} from "../../src/kernel/execution-review-validation.js";
import { EXECUTION_REVIEW_ORIGIN } from "../../src/kernel/execution-review-records.js";
import { renderTaskFile } from "../../src/kernel/tasks.js";
import { TECH_LEAD_STEP } from "../../src/kernel/steps.js";
import { DESIGN_HEADING } from "../../src/kernel/task-design.js";
import type {
  ExecutionReviewConfig,
  Outcome,
  StepRecord,
  TaskFile,
} from "../../src/kernel/types.js";
import { cause, rec, script, task } from "./helpers.js";
import { shippedFlows } from "./shipped-flows.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const CONFIG: ExecutionReviewConfig = {
  at: 20,
  ended: 1,
  parked: 4,
  raised: 2,
  milestone: 5,
  derived: 0,
};

function reviewOutcome(
  patch: NonNullable<Outcome["executionReview"]> = {
    decisions: [],
    concerns: [],
    consult: "none",
  },
): Outcome {
  return outcome({ summary: "reviewed", executionReview: patch });
}

function reviewRecord(
  seq: number,
  patch: Partial<StepRecord> = {},
): StepRecord {
  return rec(seq, {
    slug: undefined,
    step: TECH_LEAD_STEP,
    planCheckOrigin: EXECUTION_REVIEW_ORIGIN,
    ...patch,
  });
}

function input(
  tasks: TaskFile[],
  records: StepRecord[],
  config: ExecutionReviewConfig | undefined = CONFIG,
  extra: Partial<ExecutionReviewDueInput> = {},
): ExecutionReviewDueInput {
  const state = derive(tasks, records, shippedFlows());
  return {
    records,
    tasks,
    state,
    config,
    flows: shippedFlows(),
    ...extra,
  };
}

function tempQueue(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-review-queue-"));
  fs.mkdirSync(dir, { recursive: true });
  for (const [slug, text] of Object.entries(files))
    fs.writeFileSync(path.join(dir, `${slug}.md`), text, "utf8");
  return dir;
}

describe("execution review: score and due", () => {
  it("weights each event kind, and an ended review (run or not run) or an architect turn resets it", () => {
    const tasks = [
      task("a", { milestone: "m1" }),
      task("b", { milestone: "m1" }),
      task("c"),
    ];
    const events = [
      script(1, { slug: "a", step: "merge", ok: true, commit: "a" }),
      script(2, { slug: "b", step: "finish", ok: true }),
      script(3, {
        slug: "c",
        step: "park",
        ok: true,
        cause: cause("gates: red"),
      }),
      script(4, {
        slug: "a",
        step: "upscope-concern",
        outcome: outcome({
          summary: "more",
          concerns: [{ kind: "upscope", text: "more" }],
        }),
      }),
      rec(5, {
        slug: undefined,
        step: "pm",
        outcome: outcome({ summary: "derived" }),
      }),
    ];
    const weighted = {
      at: 16,
      ended: 1,
      parked: 2,
      raised: 3,
      milestone: 4,
      derived: 5,
    } satisfies ExecutionReviewConfig;
    expect(executionReviewDue(input(tasks, events, weighted))).toMatchObject({
      due: true,
      score: 16,
    });
    expect(
      executionReviewDue(input(tasks, events, { ...weighted, at: 17 })),
    ).toMatchObject({ due: false, score: 16 });

    const ended = executionReviewDue(
      input(tasks, events, { ...weighted, at: 1, ...{} }),
    );
    expect(ended.due).toBe(true);
    const resetByReview = input(
      [...tasks, task("d")],
      [
        script(1, { slug: "a", step: "merge", ok: true }),
        reviewRecord(2, { outcome: undefined }),
      ],
      { ...weighted, at: 1 },
    );
    expect(executionReviewDue(resetByReview)).toMatchObject({
      due: false,
      score: 0,
    });
    const resetByArchitect = input(
      tasks,
      [
        script(1, { slug: "a", step: "merge", ok: true }),
        rec(2, {
          slug: undefined,
          step: "architect",
          outcome: outcome({ decision: "continue", summary: "plan" }),
        }),
      ],
      { ...weighted, at: 1 },
    );
    expect(executionReviewDue(resetByArchitect)).toMatchObject({
      due: false,
      score: 0,
    });
    const afterReview = input(
      [...tasks, task("d")],
      [
        script(1, { slug: "a", step: "merge", ok: true }),
        reviewRecord(2, { outcome: undefined }),
        script(3, { slug: "d", step: "merge", ok: true }),
      ],
      { ...weighted, at: 1 },
    );
    expect(executionReviewDue(afterReview)).toMatchObject({
      due: true,
      score: 1,
    });

    const disabled = { ...input(tasks, events, CONFIG), config: undefined };
    expect(executionReviewDue(disabled)).toMatchObject({
      due: false,
      score: 0,
    });
    expect(
      executionReviewDue(input(tasks, events, { ...weighted, at: 0 })),
    ).toMatchObject({ due: false, score: 0 });
  });

  it("calls at once for a blocking waiting item, waits for a non-blocking one until nothing can start, and ignores items a not-run review saw", () => {
    const id = recordedConcernId({ kind: "risk", text: "blocking bug" });
    const raised = rec(1, {
      slug: "a",
      outcome: outcome({
        ending: { ending: "integrate" },
        concerns: [{ kind: "risk", text: "blocking bug", evidence: "x" }],
      }),
    });
    const tasks = [task("a"), task("b", { deps: ["a"] })];
    const holds = [{ steer: id, slugs: [] as string[], goal: false }];
    const config = { ...CONFIG, at: 20 };
    const blocking = input(tasks, [raised], config, { holds });
    expect(executionReviewDue(blocking)).toMatchObject({ due: true });
    expect(executionReviewDue(blocking).cause).toContain(
      "waits for the tech lead",
    );

    const nonBlocking = input([task("a"), task("b")], [raised], config, {
      holds,
    });
    expect(executionReviewDue(nonBlocking).due).toBe(false);
    const alone = input([task("a")], [raised], config, {
      holds,
    });
    expect(executionReviewDue(alone)).toMatchObject({ due: true });

    const notRun = reviewRecord(2, { outcome: undefined });
    const seen = input([task("a")], [raised, notRun], config, {
      holds,
    });
    expect(executionReviewDue(seen)).toMatchObject({ due: false });
  });
});

describe("execution review: fence", () => {
  it("stays active while due or accepted and not applied, and lifts when applied or not run", () => {
    const tasks = [task("a")];
    const due = input(
      tasks,
      [script(1, { slug: "a", step: "merge", ok: true })],
      { ...CONFIG, at: 1 },
    );
    expect(executionReviewFence(due)).toBe(true);

    const review = reviewRecord(2, {
      outcome: reviewOutcome(),
    });
    const accepted = input(
      tasks,
      [script(1, { slug: "a", step: "merge", ok: true }), review],
      { ...CONFIG, at: 20 },
    );
    expect(executionReviewDue(accepted).due).toBe(false);
    expect(executionReviewFence(accepted)).toBe(true);

    const applied = input(
      tasks,
      [
        script(1, { slug: "a", step: "merge", ok: true }),
        review,
        script(3, { step: "execution-review-apply", ok: true }),
      ],
      { ...CONFIG, at: 20 },
    );
    expect(executionReviewFence(applied)).toBe(false);

    const notRun = input(
      tasks,
      [
        script(1, { slug: "a", step: "merge", ok: true }),
        reviewRecord(2, { outcome: undefined }),
      ],
      { ...CONFIG, at: 20 },
    );
    expect(executionReviewFence(notRun)).toBe(false);
  });
});

describe("execution review: brief", () => {
  it("lists ended tasks with remarkables, open tasks, holds, passed concerns, last reasons and a standing call", () => {
    const id = recordedConcernId({ kind: "risk", text: "brief bug" });
    const tasks = [
      task("done", { milestone: "m1" }),
      task("open", {
        title: "Open title",
        milestone: "m2",
        tier: "fast",
        order: 3,
        deps: ["done"],
        source: "plan: x",
      }),
      task("held", { onHold: "ask the architect?" }),
      task("later", { deferred: "not now" }),
    ];
    const records = [
      reviewRecord(1, {
        outcome: reviewOutcome({
          decisions: [
            { slug: "open", decision: "change", reason: "sharper cut" },
          ],
          concerns: [],
          consult: "brief",
          ask: "decide the split",
        }),
      }),
      rec(2, {
        slug: "done",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "shipped it",
          remarkables: ["remark-one"],
        }),
      }),
      script(3, { slug: "done", step: "merge", ok: true }),
      rec(4, {
        slug: "open",
        outcome: outcome({
          ending: { ending: "integrate" },
          concerns: [{ kind: "risk", text: "brief bug", evidence: "x" }],
        }),
      }),
    ];
    const state = derive(tasks, records, shippedFlows());
    const holds = [{ steer: id, slugs: ["open"], goal: false }];
    const brief = executionReviewBrief({
      records,
      tasks,
      state,
      holds,
      flows: shippedFlows(),
    });
    for (const token of [
      "done",
      "merged",
      "m1",
      "shipped it",
      "remark-one",
      "open",
      "Open title",
      "status: ready",
      "milestone: m2",
      "type: development",
      "tier: fast",
      "order: 3",
      "deps: done",
      "origin: plan: x",
      "turns: 0",
      "held: ask the architect?",
      "later: not now",
      id,
      "risk",
      "brief bug",
      "raiser",
      "blocks: open",
      "sharper cut",
      "consult: brief",
      "decide the split",
    ]) {
      expect(brief, token).toContain(token);
    }
  });
});

describe("execution review: delivery", () => {
  const repos: ReturnType<typeof setupFlowRepo>[] = [];
  afterEach(() => {
    for (const repo of repos.splice(0)) cleanupFlowRepo(repo.repo);
  });

  async function fixture() {
    const setup = setupFlowRepo({});
    repos.push(setup);
    const runtime = await makeRuntime(setup.repo, setup.goal, {
      fake: new (await import("../../src/harness/fake/index.js")).FakeHarness({
        id: "fake",
      }),
    });
    return runtime;
  }

  async function checkFor(
    runtime: Awaited<ReturnType<typeof fixture>>,
    queueDir: string,
    concernIds: string[] = [],
  ) {
    const tasks = await runtime.store.listTasks();
    const records = await runtime.store.listRecords();
    const state = derive(tasks, records, runtime.configs.process.flows);
    return {
      kind: "execution-review" as const,
      iteration: 1,
      queueDir,
      taskTexts: await runtime.store.tasks.texts(),
      state,
      concernIds: new Set(concernIds),
    };
  }

  it("applies a new and a changed unstarted task; sends back a started file, a cycle, a missing decision and an unknown concern id; drops only what stays invalid", async () => {
    const runtime = await fixture();
    await writeTask(runtime, task("change-me", { title: "old" }));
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
          summary: "started work",
        }),
      },
    );
    const queueDir = tempQueue({
      "change-me": renderTaskFile(task("change-me", { title: "new" })),
      "new-one": renderTaskFile(
        task("new-one", { source: "tech-lead: 1", title: "New" }),
      ),
      started: renderTaskFile(task("started", { title: "tampered" })),
      "cycle-a": renderTaskFile(
        task("cycle-a", { source: "tech-lead: 1", deps: ["cycle-b"] }),
      ),
      "cycle-b": renderTaskFile(
        task("cycle-b", { source: "tech-lead: 1", deps: ["cycle-a"] }),
      ),
      missing: renderTaskFile(task("missing", { source: "tech-lead: 1" })),
    });
    const out = reviewOutcome({
      decisions: [
        { slug: "change-me", decision: "change", reason: "sharper" },
        { slug: "new-one", decision: "add", reason: "needed" },
        { slug: "started", decision: "change", reason: "too late" },
        { slug: "cycle-a", decision: "add", reason: "a" },
        { slug: "cycle-b", decision: "add", reason: "b" },
      ],
      concerns: [{ id: "unknown-id", action: "dismiss", reason: "not real" }],
      consult: "none",
    });
    const check = await checkFor(runtime, queueDir, ["known-id"]);
    const resolution = await resolveExecutionReview(runtime, check, out);
    expect([...resolution.files.keys()].sort()).toEqual([
      "change-me",
      "new-one",
    ]);
    const findings = resolution.findings.join("\n");
    expect(findings).toContain('task "started" has started');
    expect(findings).toContain("dependency cycle");
    expect(findings).toContain(
      'task "missing" was delivered without a decision',
    );
    expect(findings).toContain('concern id "unknown-id" is not in the brief');
    const filtered = acceptedExecutionReviewOutcome(out, resolution);
    expect(
      filtered.executionReview?.decisions.map((d) => d.slug).sort(),
    ).toEqual(["change-me", "new-one"]);
    expect(filtered.executionReview?.concerns).toEqual([]);
  });

  it("applies cancel by derivation and keeps release and hold in the file; cancels only unstarted tasks nothing waits for", async () => {
    const runtime = await fixture();
    await writeTask(runtime, task("cancel-me"));
    await writeTask(runtime, task("blocked-cancel"));
    await writeTask(runtime, task("waiter", { deps: ["blocked-cancel"] }));
    await writeTask(runtime, task("hold-me", { title: "old" }));
    await writeTask(runtime, task("release-me", { onHold: "was held" }));
    const queueDir = tempQueue({
      "hold-me": renderTaskFile(
        task("hold-me", { title: "new", onHold: "ask" }),
      ),
      "release-me": renderTaskFile(
        task("release-me", { title: "new", onHold: undefined }),
      ),
      waiter: renderTaskFile(task("waiter", { deps: ["ghost"] })),
    });
    const out = reviewOutcome({
      decisions: [
        { slug: "cancel-me", decision: "cancel", reason: "unneeded" },
        { slug: "blocked-cancel", decision: "cancel", reason: "unneeded" },
        { slug: "hold-me", decision: "hold", reason: "ask" },
        { slug: "release-me", decision: "release", reason: "answered" },
        { slug: "waiter", decision: "change", reason: "attempted" },
      ],
      concerns: [],
      consult: "none",
    });
    const check = await checkFor(runtime, queueDir);
    const resolution = await resolveExecutionReview(runtime, check, out);
    expect(resolution.findings.join("\n")).toContain("wait for it");
    expect(resolution.decisions.map((d) => d.slug).sort()).toEqual([
      "cancel-me",
      "hold-me",
      "release-me",
    ]);
    expect(resolution.files.get("hold-me")).toContain("onHold: ask");
    expect(resolution.files.get("release-me")).not.toContain("onHold");

    const review = reviewRecord(20, {
      outcome: acceptedExecutionReviewOutcome(out, resolution),
    });
    const tasks = await runtime.store.listTasks();
    const state = derive(tasks, [review], runtime.configs.process.flows);
    expect(state.tasks["cancel-me"]?.status).toBe("cancelled");
    expect(state.tasks["blocked-cancel"]?.status).not.toBe("cancelled");
  });

  it("ends concerns with task, resolve, dismiss or leaves them for the architect with the reason", async () => {
    const ids = {
      task: recordedConcernId({ kind: "risk", text: "one" }),
      resolve: recordedConcernId({ kind: "risk", text: "two" }),
      dismiss: recordedConcernId({ kind: "risk", text: "three" }),
      architect: recordedConcernId({ kind: "risk", text: "four" }),
    };
    const texts = ["one", "two", "three", "four"];
    const records: StepRecord[] = [
      rec(1, {
        slug: "a",
        outcome: outcome({
          ending: { ending: "integrate" },
          concerns: texts.map((text) => ({
            kind: "risk",
            text,
            evidence: "x",
          })),
        }),
      }),
      reviewRecord(2, {
        outcome: reviewOutcome({
          decisions: [],
          concerns: [
            { id: ids.task, action: "task", slug: "t", reason: "into t" },
            { id: ids.resolve, action: "resolve", reason: "done" },
            { id: ids.dismiss, action: "dismiss", reason: "no use" },
            { id: ids.architect, action: "architect", reason: "beyond design" },
          ],
          consult: "none",
        }),
      }),
    ];
    const derived = deriveConcerns(records, { tasks: [task("a"), task("t")] });
    expect(derived.dispositions.get(ids.task)?.kind).toBe("follow-up");
    expect(derived.dispositions.get(ids.resolve)?.kind).toBe("addressed");
    expect(derived.dispositions.get(ids.dismiss)?.kind).toBe("dismissed");
    expect(derived.dispositions.get(ids.architect)).toMatchObject({
      kind: "architect",
      reason: "beyond design",
    });
  });

  it("expands accepted task text before sealing, so replay writes the final text", async () => {
    const runtime = await fixture();
    await runtime.store.plans.write(
      { kind: "goal" },
      "# Plan\n\n## Design\n\nThe fresh design.\n",
    );
    await writeTask(
      runtime,
      task("design-me", {
        design: ["Design"],
        body: `Why: old.\n\n${DESIGN_HEADING}\n\nThe old design.`,
      }),
    );
    const queueDir = tempQueue({
      "design-me": renderTaskFile(
        task("design-me", {
          title: "new",
          design: ["Design"],
          revision: 1,
          body: `Why: old.\n\n${DESIGN_HEADING}\n\nThe old design.`,
        }),
      ),
    });
    const out = reviewOutcome({
      decisions: [{ slug: "design-me", decision: "change", reason: "revised" }],
      concerns: [],
      consult: "none",
    });
    const check = await checkFor(runtime, queueDir);
    const resolution = await resolveExecutionReview(runtime, check, out);
    expect(resolution.findings).toEqual([]);
    const sealed = resolution.files.get("design-me") ?? "";
    expect(sealed).toContain("The fresh design.");
    expect(sealed).not.toContain("The old design.");
    const review = await runtime.store.appendRecord(
      {
        iteration: 1,
        step: TECH_LEAD_STEP,
        round: 1,
        actor: "agent",
        planCheckOrigin: EXECUTION_REVIEW_ORIGIN,
      },
      {
        ok: true,
        stop: { kind: "done" },
        outcome: acceptedExecutionReviewOutcome(out, resolution),
      },
    );
    await storeExecutionReviewFiles(runtime, review, resolution.files);
    expect(await applyPendingExecutionReview(runtime)).toBe(true);
    expect((await runtime.store.readTask("design-me"))?.body).toContain(
      "The fresh design.",
    );
    expect(await applyPendingExecutionReview(runtime)).toBe(false);
  });

  it("releases waiting follow-ups named by an ended review", () => {
    const records = [
      reviewRecord(1, {
        outcome: reviewOutcome(),
        followUpReviewSlugs: ["waiting"],
      }),
    ];
    expect(followUpReviewVerdicts(records).get("waiting")).toMatchObject({
      action: "not-run",
      reason: "released by execution review",
    });
  });

  it("seals accepted files with the record, applies them once on the next pass, and leaves live files alone before acceptance", async () => {
    const runtime = await fixture();
    await writeTask(runtime, task("a", { title: "live" }));
    // Unaccepted orphan record: nothing applies.
    const open = await runtime.store.startRecord({
      iteration: 1,
      step: TECH_LEAD_STEP,
      round: 1,
      actor: "agent",
      planCheckOrigin: EXECUTION_REVIEW_ORIGIN,
    });
    expect(await applyPendingExecutionReview(runtime)).toBe(false);
    expect((await runtime.store.readTask("a"))?.title).toBe("live");
    await open.finish({ stop: { kind: "refusal", details: "test" } });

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
        ["a", renderTaskFile(task("a", { title: "from review" }))],
        ["b", renderTaskFile(task("b", { source: "tech-lead: 1" }))],
      ]),
    );
    expect(
      [...readExecutionReviewFiles(runtime, review).keys()].sort(),
    ).toEqual(["a", "b"]);
    expect(await applyPendingExecutionReview(runtime)).toBe(true);
    expect((await runtime.store.readTask("a"))?.title).toBe("from review");
    expect((await runtime.store.readTask("b"))?.source).toBe("tech-lead: 1");
    const applied = (await runtime.store.listRecords()).filter(
      (r) => r.step === "execution-review-apply",
    );
    expect(applied).toHaveLength(1);
    expect(await applyPendingExecutionReview(runtime)).toBe(false);
    expect(
      (await runtime.store.listRecords()).filter(
        (r) => r.step === "execution-review-apply",
      ),
    ).toHaveLength(1);
  });
});
