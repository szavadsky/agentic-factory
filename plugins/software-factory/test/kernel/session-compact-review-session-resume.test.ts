import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { type SessionRef } from "../../src/harness/types.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { followUpSession } from "../../src/kernel/flow-context.js";
import { RESUME_FALLBACK_STEP } from "../../src/kernel/flow-context-sessions.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { noBound } from "../helpers/consult-bound.js";
import { rec, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

/** The implement step's fix switches to a second harness and keeps the transcript. */
function crossHarnessFlow(otherModel: string) {
  return {
    process: {
      flows: {
        "implement-review": {
          steps: [
            {
              id: "implement",
              prompt: "implementer",
              alias: "implementer",
              followUp: {
                mode: "different-model",
                alias: "implementer-other",
                keepSession: true,
              },
            },
            {
              id: "review",
              prompt: "reviewer",
              alias: "reviewer",
              review: true,
              changeRequests: 2,
              deliverable: "verdict",
            },
          ],
        },
      },
    },
    aliases: {
      architect: { harness: "fake", model: "fake-architect" },
      pm: { harness: "fake", model: "fake-pm" },
      implementer: { harness: "fake", model: "fake-impl" },
      reviewer: { harness: "fake", model: "fake-review" },
      steward: { harness: "fake", model: "fake-steward" },
      "plan-checker": { harness: "fake", model: "fake-check" },
      intent: { harness: "fake", model: "fake-intent" },
      "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
      "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
      "implementer-other": { harness: "other", model: otherModel },
    },
  };
}

/** Implement and both reviews on `fake`; the fix runs on `other`. */
function scriptCrossHarness(fake: FakeHarness, other: FakeHarness): void {
  fake.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
    ctx.writeOutcome(outcome({ summary: "v1", changeSummary: "add task.txt" }));
    return fakeTurnResult(req);
  });
  fake.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "needs a fix",
        verdict: "changes",
        changeSummary: "request v2",
      }),
    );
    return fakeTurnResult(req);
  });
  other.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v2\n", "utf8");
    ctx.writeOutcome(
      outcome({ summary: "v2", changeSummary: "update task.txt" }),
    );
    return fakeTurnResult(req);
  });
  fake.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({ summary: "approved", verdict: "approve", changeSummary: "v2" }),
    );
    return fakeTurnResult(req);
  });
}

async function startsDeNovoReasonLoggedAliasPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const fake = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake });
  const taskFile = task("task", { scope: ["task.txt"] });
  await writeTask(runtime, taskFile);
  const worktree = (await ensureTaskWorktree(runtime, taskFile)).path;
  const now = new Date().toISOString();
  const prior: SessionRef = {
    harness: "fake",
    id: "review-session",
    cwd: worktree,
    model: { id: "fake-review" },
    lastRequestStartedAt: now,
    retentionTier: "short",
    compacted: true,
  };
  const records = [
    rec(1, {
      slug: "task",
      step: "review",
      alias: "reviewer",
      session: prior,
    }),
  ];
  const moved: SessionRef = { ...prior, cwd: "/tmp/elsewhere" };
  const movedRecords = [
    rec(1, {
      slug: "task",
      step: "review",
      alias: "reviewer",
      session: moved,
    }),
  ];

  return { fake, runtime, taskFile, worktree, records, movedRecords };
}

async function startsDeNovoReasonLoggedAliasPart2(
  warnings: string[],
  scope: Awaited<ReturnType<typeof startsDeNovoReasonLoggedAliasPart1>>,
) {
  const { runtime, taskFile, fake, records, worktree, movedRecords } = scope;
  expect(
    await followUpSession(
      runtime,
      taskFile,
      {
        prompt: "reviewer",
        alias: "implementer",
        harness: fake,
        model: { id: "fake-review" },
        tiers: [{ harness: fake, model: { id: "fake-review" } }],
        tierOffset: 0,
      },
      "review",
      { iteration: 2, round: 3 },
      records,
      worktree,
    ),
  ).toBeUndefined();
  expect(
    await followUpSession(
      runtime,
      taskFile,
      {
        prompt: "reviewer",
        alias: "reviewer",
        harness: fake,
        model: { id: "fake-review" },
        tiers: [{ harness: fake, model: { id: "fake-review" } }],
        tierOffset: 0,
      },
      "review",
      { iteration: 2, round: 3 },
      movedRecords,
      worktree,
    ),
  ).toBeUndefined();
  expect(warnings.join("\n")).toContain("alias changed");
  expect(warnings.join("\n")).toContain("does not match worktree");
}

async function startsDeNovoReasonLoggedAliasPart3(
  scope: Awaited<ReturnType<typeof startsDeNovoReasonLoggedAliasPart1>>,
): Promise<void> {
  const { runtime, taskFile, fake, records, worktree } = scope;
  // Same-harness resume writes no record; each refused resume writes one.
  const resumed = await followUpSession(
    runtime,
    taskFile,
    {
      prompt: "reviewer",
      alias: "reviewer",
      harness: fake,
      model: { id: "fake-review" },
      tiers: [{ harness: fake, model: { id: "fake-review" } }],
      tierOffset: 0,
    },
    "review",
    { iteration: 2, round: 3 },
    records,
    worktree,
  );
  expect(resumed?.id).toBe("review-session");
  const fallbacks = (await runtime.store.listRecords()).filter(
    (r) => r.step === RESUME_FALLBACK_STEP,
  );
  expect(fallbacks).toHaveLength(2);
  expect(fallbacks.map((r) => r.cause?.kind)).toEqual(["resume", "resume"]);
  expect(fallbacks[0]!.cause?.detail).toContain(
    'alias changed from "reviewer" to "implementer"',
  );
  expect(fallbacks[1]!.cause?.detail).toContain("does not match worktree");
  for (const fallback of fallbacks) {
    expect(fallback.slug).toBe("task");
    expect(fallback.actor).toBe("script");
    expect(fallback.ok).toBe(false);
    // The prior session is iteration 1: the record follows the turn starting now.
    expect(fallback.iteration).toBe(2);
    expect(fallback.round).toBe(3);
  }
}

function registerReviewSessionResumePart4(): void {
  it("keeps the compacted transcript across a declared same-model cross-harness switch", async () => {
    const { repo, goal } = setupFlowRepo(crossHarnessFlow("fake-impl"));
    try {
      const fake = new FakeHarness({ id: "fake" });
      const other = new FakeHarness({ id: "other" });
      scriptCrossHarness(fake, other);
      const runtime = await makeRuntime(repo, goal, { fake, other });
      runtime.configs.run.portability = [{ from: "fake", to: "other" }];
      await writeTask(runtime, task("task", { scope: ["task.txt"] }));
      await runDispatch(runtime, { ...noBound, iteration: 1 });

      const implement = (await runtime.store.listRecords())
        .filter((r) => r.slug === "task" && r.step === "implement")
        .sort((a, b) => a.seq - b.seq);
      expect(implement.map((r) => r.alias)).toEqual([
        "implementer",
        "implementer-other",
      ]);
      expect(other.calls).toHaveLength(1);
      expect(other.calls[0]!.model.id).toBe("fake-impl");
      // The declared edge admits the compacted session; the fix continues it.
      expect(other.calls[0]!.session?.id).toBe(implement[0]!.session!.id);
      expect(other.calls[0]!.session?.compacted).toBe(true);
      // A resumed ref keeps the harness that recorded it.
      expect(implement[1]!.session?.id).toBe(implement[0]!.session!.id);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("starts de novo across a declared cross-harness model switch", async () => {
    const { repo, goal } = setupFlowRepo(crossHarnessFlow("fake-strong"));
    try {
      const fake = new FakeHarness({ id: "fake" });
      const other = new FakeHarness({ id: "other" });
      scriptCrossHarness(fake, other);
      const runtime = await makeRuntime(repo, goal, { fake, other });
      runtime.configs.run.portability = [{ from: "fake", to: "other" }];
      await writeTask(runtime, task("task", { scope: ["task.txt"] }));
      await runDispatch(runtime, { ...noBound, iteration: 1 });

      const records = await runtime.store.listRecords();
      const implement = records
        .filter((r) => r.slug === "task" && r.step === "implement")
        .sort((a, b) => a.seq - b.seq);
      expect(other.calls).toHaveLength(1);
      expect(other.calls[0]!.model.id).toBe("fake-strong");
      // Portability alone does not carry the session across a model switch.
      expect(other.calls[0]!.session).toBeUndefined();
      expect(implement[1]!.session?.harness).toBe("other");
      const fallbacks = records.filter((r) => r.step === RESUME_FALLBACK_STEP);
      expect(fallbacks).toHaveLength(1);
      expect(fallbacks[0]!.cause?.detail).toContain(
        'session model "fake-impl" is not "fake-strong"',
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerReviewSessionResumePart5(): void {
  it("writes a resume error record before the de novo turn on an undeclared harness edge", async () => {
    const { repo, goal } = setupFlowRepo(crossHarnessFlow("fake-impl"));
    try {
      const fake = new FakeHarness({ id: "fake" });
      const other = new FakeHarness({ id: "other" });
      scriptCrossHarness(fake, other);
      const runtime = await makeRuntime(repo, goal, { fake, other });
      await writeTask(runtime, task("task", { scope: ["task.txt"] }));
      await runDispatch(runtime, { ...noBound, iteration: 1 });

      const records = await runtime.store.listRecords();
      const implement = records
        .filter((r) => r.slug === "task" && r.step === "implement")
        .sort((a, b) => a.seq - b.seq);
      expect(implement.map((r) => r.alias)).toEqual([
        "implementer",
        "implementer-other",
      ]);
      expect(other.calls).toHaveLength(1);
      expect(other.calls[0]!.session).toBeUndefined();
      // No session crosses: the fix records a fresh session on the new harness.
      expect(implement[1]!.session?.harness).toBe("other");
      expect(implement[1]!.session?.compacted).toBe(true);
      // The de novo turn carries the rendered prompt and its links.
      expect(other.calls[0]!.prompt).toContain("task.md");

      // The resume failure is a kernel record naming the harness pair, and
      // it lands before the de novo turn. Exactly one, so it cannot loop.
      const fallbacks = records.filter((r) => r.step === RESUME_FALLBACK_STEP);
      expect(fallbacks).toHaveLength(1);
      const fallback = fallbacks[0]!;
      expect(fallback.slug).toBe("task");
      expect(fallback.actor).toBe("script");
      expect(fallback.ok).toBe(false);
      expect(fallback.cause?.kind).toBe("resume");
      expect(fallback.cause?.detail).toContain(
        'harness "fake" is not portable to "other"',
      );
      expect(fallback.seq).toBeLessThan(implement[1]!.seq);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerReviewSessionResumePart6(): void {
  it("resumes only its own step session, never the implementer's on a shared alias", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const fake = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake });
      const taskFile = task("task", { scope: ["task.txt"] });
      await writeTask(runtime, taskFile);
      const worktree = (await ensureTaskWorktree(runtime, taskFile)).path;
      const now = new Date().toISOString();
      const session = (id: string): SessionRef => ({
        harness: "fake",
        id,
        cwd: worktree,
        model: { id: "fake-review" },
        lastRequestStartedAt: now,
        retentionTier: "short",
        compacted: true,
      });
      const records = [
        rec(1, {
          slug: "task",
          step: "implement",
          alias: "reviewer",
          session: session("impl-session"),
        }),
        rec(2, {
          slug: "task",
          step: "review",
          alias: "reviewer",
          session: session("review-session"),
        }),
        rec(3, {
          slug: "task",
          step: "implement",
          alias: "reviewer",
          session: session("impl-fix-session"),
        }),
      ];
      const resumed = await followUpSession(
        runtime,
        taskFile,
        {
          prompt: "reviewer",
          alias: "reviewer",
          harness: fake,
          model: { id: "fake-review" },
          tiers: [{ harness: fake, model: { id: "fake-review" } }],
          tierOffset: 0,
        },
        "review",
        { iteration: 1, round: 1 },
        records,
        worktree,
      );
      expect(resumed?.id).toBe("review-session");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerReviewSessionResumePart7(): void {
  it("starts de novo with the reason logged on an alias change or cwd mismatch", async () => {
    const { repo, goal } = setupFlowRepo();
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const scope1 = await startsDeNovoReasonLoggedAliasPart1(repo, goal);
      await startsDeNovoReasonLoggedAliasPart2(warnings, scope1);
      await startsDeNovoReasonLoggedAliasPart3(scope1);
    } finally {
      console.warn = originalWarn;
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerReviewSessionResumeGoneDir(): void {
  it("starts de novo with a resume-fallback record when the session directory is gone", async () => {
    const { repo, goal } = setupFlowRepo();
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const fake = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake });
      const taskFile = task("task", { scope: ["task.txt"] });
      await writeTask(runtime, taskFile);
      const worktree = (await ensureTaskWorktree(runtime, taskFile)).path;
      const goneDir = path.join(worktree, "pruned-session-home");
      const prior: SessionRef = {
        harness: "fake",
        id: "review-session",
        dir: goneDir,
        cwd: worktree,
        model: { id: "fake-review" },
        lastRequestStartedAt: new Date().toISOString(),
        retentionTier: "short",
        compacted: true,
      };
      const records = [
        rec(1, {
          slug: "task",
          step: "review",
          alias: "reviewer",
          session: prior,
        }),
      ];
      const resumed = await followUpSession(
        runtime,
        taskFile,
        {
          prompt: "reviewer",
          alias: "reviewer",
          harness: fake,
          model: { id: "fake-review" },
          tiers: [{ harness: fake, model: { id: "fake-review" } }],
          tierOffset: 0,
        },
        "review",
        { iteration: 1, round: 1 },
        records,
        worktree,
      );
      expect(resumed).toBeUndefined();
      expect(warnings.join("\n")).toContain("session directory");
      expect(warnings.join("\n")).toContain(goneDir);
      const fallbacks = (await runtime.store.listRecords()).filter(
        (r) => r.step === RESUME_FALLBACK_STEP,
      );
      expect(fallbacks).toHaveLength(1);
      expect(fallbacks[0]!.ok).toBe(false);
      expect(fallbacks[0]!.cause?.kind).toBe("resume");
      expect(fallbacks[0]!.cause?.detail).toContain(goneDir);
    } finally {
      console.warn = originalWarn;
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

describe("review session resume", () => {
  registerReviewSessionResumePart4();

  registerReviewSessionResumePart5();

  registerReviewSessionResumePart6();

  registerReviewSessionResumePart7();

  registerReviewSessionResumeGoneDir();
});
