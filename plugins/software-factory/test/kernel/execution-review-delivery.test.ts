import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { recordedConcernId } from "../../src/core/concerns.js";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import { derive } from "../../src/kernel/derive.js";
import {
  applyPendingExecutionReview,
  readExecutionReviewFiles,
  storeExecutionReviewFiles,
} from "../../src/kernel/execution-review-apply.js";
import { EXECUTION_REVIEW_ORIGIN } from "../../src/kernel/execution-review-records.js";
import {
  acceptedExecutionReviewOutcome,
  executionReviewFindings,
  resolveExecutionReview,
} from "../../src/kernel/execution-review-validation.js";
import { followUpReviewVerdicts } from "../../src/kernel/follow-up-review.js";
import { TECH_LEAD_STEP } from "../../src/kernel/steps.js";
import { DESIGN_HEADING } from "../../src/kernel/task-design.js";
import { renderTaskFile } from "../../src/kernel/tasks.js";
import type {
  ExecutionReview,
  StepRecord,
  TaskFile,
} from "../../src/kernel/types.js";
import { reviewOutcome, reviewRecord } from "./execution-review-helpers.js";
import { rec, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function tempQueue(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-review-queue-"));
  fs.mkdirSync(dir, { recursive: true });
  for (const [slug, text] of Object.entries(files))
    fs.writeFileSync(path.join(dir, `${slug}.md`), text, "utf8");
  return dir;
}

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

describe("execution review: delivery", () => {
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
    const resolution = await resolveExecutionReview(
      runtime,
      check,
      out.executionReview!,
    );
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
    const resolution = await resolveExecutionReview(
      runtime,
      check,
      out.executionReview!,
    );
    expect(resolution.findings.join("\n")).toContain(
      'cannot cancel "blocked-cancel"',
    );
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

  it("cancels a chain of tasks and one member of a milestone others wait for, never the last", async () => {
    const runtime = await fixture();
    for (const item of [
      task("base"),
      task("next", { deps: ["base"] }),
      task("m-one", { milestone: "m1" }),
      task("m-two", { milestone: "m1" }),
      task("release", { deps: ["m1"] }),
    ])
      await writeTask(runtime, item);
    const check = await checkFor(runtime, tempQueue({}));
    const cancelled = async (...slugs: string[]) =>
      (
        await resolveExecutionReview(runtime, check, {
          decisions: slugs.map((slug) => ({
            slug,
            decision: "cancel",
            reason: "unneeded",
          })),
          concerns: [],
          consult: "none",
        })
      ).decisions.map(({ slug }) => slug);
    expect(await cancelled("base", "next")).toEqual(["base", "next"]);
    expect(await cancelled("base")).toEqual([]);
    expect(await cancelled("m-one")).toEqual(["m-one"]);
    expect(await cancelled("m-one", "m-two")).toEqual([]);
  });

  it("refuses what is not his: deferral, the kernel's task type, a concern its task does not cite, a review without a report", async () => {
    const runtime = await fixture();
    await writeTask(runtime, task("plain"));
    await writeTask(runtime, task("later", { deferred: "not now" }));
    const problem = async (
      patch: Partial<TaskFile>,
      slug = "plain",
      concerns: ExecutionReview["concerns"] = [],
    ) => {
      const queue = tempQueue({ [slug]: renderTaskFile(task(slug, patch)) });
      const check = await checkFor(runtime, queue, ["c-1"]);
      const { findings } = await resolveExecutionReview(runtime, check, {
        decisions: [{ slug, decision: "change", reason: "better" }],
        concerns,
        consult: "none",
      });
      return findings.join("\n");
    };
    expect(await problem({ title: "new" })).toBe("");
    expect(await problem({ deferred: "later" })).toContain("sets deferred");
    expect(await problem({}, "later")).toContain("is deferred");
    expect(await problem({ type: CICD_REPAIR_TYPE })).toContain("kernel-owned");
    expect(
      await problem({}, "plain", [
        { id: "c-1", action: "task", slug: "plain", reason: "goes there" },
      ]),
    ).toContain("does not cite it");
    const check = await checkFor(runtime, tempQueue({}));
    expect(
      await executionReviewFindings(runtime, check, outcome({})),
    ).toHaveLength(1);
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
});

describe("execution review: sealing and replay", () => {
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
    const resolution = await resolveExecutionReview(
      runtime,
      check,
      out.executionReview!,
    );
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
