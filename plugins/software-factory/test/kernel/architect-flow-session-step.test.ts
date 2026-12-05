import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import { architectureFlowForReason } from "../../src/kernel/architect-flow.js";
import {
  ARCHITECT_COMPACT_STEP,
  lastOwnerSession,
  planOwnerSelector,
} from "../../src/kernel/architect-session.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { architectureFlowsSchema } from "../../src/kernel/config/architect-flow-schema.js";
import {
  PLAN_RETURN_STEP,
  PLAN_REVIEW_STEP,
} from "../../src/kernel/plan-review.js";
import { MAIN_ARCHITECT } from "../../src/kernel/tasks.js";
import type {
  ArchitectReason,
  Outcome,
  PlanReviewOutcome,
} from "../../src/kernel/types.js";
import { simpleTask } from "./e2e-helpers.js";
import { ALIASES, FINDINGS, reviewed } from "./plan-review-fixtures.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const CODE_FINDINGS: PlanReviewOutcome = {
  technical: [
    { planLine: "plan.md:3", finding: "the merged code skips the retry path" },
  ],
  planNotes: [],
};

interface Seen {
  codereviewSession?: SessionRef;
  codereviewPrompt?: string;
  returnSession?: SessionRef;
  returnPrompt?: string;
  returned: boolean;
}

/** The shipped flow on a relaunch: architect, codereview, planreview, return, pm. */
async function runShippedFlow(
  codeFindings: PlanReviewOutcome,
  findingCount: number,
) {
  const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const planPath = path.join(runtime.store.goalDir, "plan.md");
  fs.writeFileSync(planPath, "# Plan\n\n- alpha\n", "utf8");
  const seen: Seen = { returned: false };
  harness.script((req, ctx) => {
    fs.appendFileSync(planPath, "\n## alpha\n", "utf8");
    ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
    return fakeTurnResult(req);
  });
  harness.script(
    (req, ctx) => {
      seen.codereviewSession = req.session;
      seen.codereviewPrompt = req.prompt;
      ctx.writeOutcome(reviewed("reviewed the code", codeFindings));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "codereview" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(reviewed("reviewed the plan", FINDINGS));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: PLAN_REVIEW_STEP }) },
  );
  harness.script(
    (req, ctx) => {
      seen.returned = true;
      seen.returnSession = req.session;
      seen.returnPrompt = req.prompt;
      ctx.writeOutcome(
        outcome({
          summary: "answered every finding",
          planReviewMarks: Array.from({ length: findingCount }, (_, i) => ({
            finding: i + 1,
            mark: "helpful" as const,
          })),
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: PLAN_RETURN_STEP }) },
  );
  harness.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
    return fakeTurnResult(req);
  });
  await runBoundary(runtime, { relaunch: false, launchReason: "relaunch" });
  return { repo, runtime, seen, harness };
}

describe("architect flow step sharing the architect session", () => {
  it("resumes the architect session, compacts after it, and feeds its findings to the return", async () => {
    const { repo, runtime, seen, harness } = await runShippedFlow(
      CODE_FINDINGS,
      3,
    );
    try {
      const records = await runtime.store.listRecords();
      const architect = records.find((record) => record.step === "architect");
      const codereview = records.find((record) => record.step === "codereview");
      // The architect's own settle defers; the last sharing step compacts.
      expect(architect?.session?.compacted).toBeFalsy();
      expect(seen.codereviewSession?.id).toBe(architect?.session?.id);
      // The session is the architect's; the prompt stays the step's own.
      expect(seen.codereviewPrompt).toContain(
        "reviewing the code that landed since your last turn",
      );
      expect(codereview?.session?.compacted).toBe(true);
      expect(seen.returnSession?.id).toBe(codereview?.session?.id);
      expect(seen.returnSession?.compacted).toBe(true);
      // The settle compacted the shared session once; the flow's exit does not
      // compact it again.
      expect(
        harness.compactions.filter((ref) => ref.id === architect?.session?.id),
      ).toHaveLength(1);
      // Plan-review findings first, the step's after them, tagged by step id.
      expect(seen.returnPrompt).toContain(
        "2. [codereview] plan.md:3 — the merged code skips the retry path",
      );
      expect(seen.returnPrompt).toContain("1. plan.md:12");
      const returned = records.find((r) => r.step === PLAN_RETURN_STEP);
      expect(returned?.outcome?.planReviewMarks).toHaveLength(3);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("adds nothing to the return when the step finds nothing", async () => {
    const { repo, runtime, seen } = await runShippedFlow(
      { technical: [], planNotes: [] },
      2,
    );
    try {
      expect(seen.returnPrompt).not.toMatch(/^\d+\. \[codereview\]/m);
      const records = await runtime.store.listRecords();
      expect(
        records.find((record) => record.step === "codereview")?.session
          ?.compacted,
      ).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);
});

/**
 * Runs a flow of architect, one custom `auditstep` and pm, with the step
 * answering `audit`. A return turn scripted here records its prompt, so a
 * return that runs without findings is visible as well.
 */
async function runAuditFlow(audit: Outcome) {
  const { repo, goal } = setupFlowRepo({
    process: {
      architecture: {
        flows: [
          {
            when: ["initial"],
            steps: [
              { id: "architect" },
              { id: "auditstep", prompt: "auditstep", alias: "architect" },
              { id: "pm" },
            ],
          },
        ],
      },
    },
  });
  fs.mkdirSync(path.join(repo.dir, ".factory/prompts"), { recursive: true });
  fs.writeFileSync(
    path.join(repo.dir, ".factory/prompts/auditstep.md"),
    "Audit.\n",
    "utf8",
  );
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "plan.md"),
    "# Plan\n\n- alpha\n",
    "utf8",
  );
  let returnPrompt = "";
  harness.script((req, ctx) => {
    fs.appendFileSync(
      path.join(runtime.store.goalDir, "plan.md"),
      "\n## alpha\n",
      "utf8",
    );
    ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
    return fakeTurnResult(req);
  });
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(audit);
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "auditstep" }) },
  );
  harness.script(
    (req, ctx) => {
      returnPrompt = req.prompt;
      ctx.writeOutcome(
        outcome({
          summary: "answered",
          planReviewMarks: [{ finding: 1, mark: "helpful" as const }],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: PLAN_RETURN_STEP }) },
  );
  harness.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
    return fakeTurnResult(req);
  });
  try {
    await runBoundary(runtime, { relaunch: false });
    return { records: await runtime.store.listRecords(), returnPrompt };
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("architect return without a planreview step", () => {
  it("marks a custom step's findings in a flow of architect, step and pm", async () => {
    const { records, returnPrompt } = await runAuditFlow(
      reviewed("audited", CODE_FINDINGS),
    );
    const steps = records.map((r) => r.step);
    expect(steps).not.toContain(PLAN_REVIEW_STEP);
    expect(steps.indexOf("auditstep")).toBeLessThan(
      steps.indexOf(PLAN_RETURN_STEP),
    );
    expect(steps.indexOf(PLAN_RETURN_STEP)).toBeLessThan(steps.indexOf("pm"));
    expect(returnPrompt).toContain(
      "1. [auditstep] plan.md:3 — the merged code skips the retry path",
    );
    expect(
      records.find((r) => r.step === PLAN_RETURN_STEP)?.outcome
        ?.planReviewMarks,
    ).toHaveLength(1);
  }, 90_000);

  it("runs no return for a custom step that raises no findings", async () => {
    const { records, returnPrompt } = await runAuditFlow(
      reviewed("audited", { technical: [], planNotes: [] }),
    );
    const steps = records.map((r) => r.step);
    expect(steps).toContain("auditstep");
    expect(steps).toContain("pm");
    expect(steps).not.toContain(PLAN_RETURN_STEP);
    expect(returnPrompt).toBe("");
  }, 90_000);

  it("runs no return for a custom step that raises only a plan note", async () => {
    const { records, returnPrompt } = await runAuditFlow(
      reviewed("audited", {
        technical: [],
        planNotes: [{ planLine: "plan.md:3", finding: "alpha repeats beta" }],
      }),
    );
    const steps = records.map((r) => r.step);
    expect(steps).toContain("auditstep");
    expect(steps).toContain("pm");
    expect(steps).not.toContain(PLAN_RETURN_STEP);
    expect(returnPrompt).toBe("");
  }, 90_000);
});

describe("deferred compaction when the shared-session span aborts", () => {
  it("compacts the architect session when the consult blocks before the sharing step", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: {
        ...ALIASES,
        "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
      },
    });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n\n- alpha\n", "utf8");
      // Only the PM writes task files: the boundary's post-turn guard blocks
      // right after the architect, before the sharing step runs.
      const blockAfterArchitect =
        (task: string): FakeTurnHandler =>
        (req, ctx) => {
          fs.appendFileSync(planPath, `\n## ${task}\n`, "utf8");
          fs.writeFileSync(
            path.join(runtime.store.goalDir, "tasks", `${task}.md`),
            simpleTask(task, `${task}.txt`),
            "utf8",
          );
          ctx.writeOutcome(
            outcome({ summary: "planned", decision: "continue" }),
          );
          return fakeTurnResult(req);
        };
      harness.script(blockAfterArchitect("sneak"), {
        when: whenTurn({ step: "architect" }),
      });

      const result = await runBoundary(runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });
      expect(result.decision).toBe("blocked");
      expect(result.cause).toContain("task file");

      const records = await runtime.store.listRecords();
      const architect = records.find((record) => record.step === "architect");
      // The block reached the flow's exit before any sharing step settled.
      expect(architect?.session?.compacted).toBeFalsy();
      expect(architect?.compactUsage).toBeUndefined();
      expect(records.some((record) => record.step === "codereview")).toBe(
        false,
      );
      const sessionId = architect?.session?.id;
      if (sessionId === undefined) {
        throw new Error("the architect turn recorded no session");
      }
      expect(harness.compactions.map((ref) => ref.id)).toEqual([sessionId]);

      // The compacted ref and the compaction's spend sit on one record the
      // next resume reads; the architect's own record carries neither.
      const compactRecords = records.filter(
        (record) => record.step === ARCHITECT_COMPACT_STEP,
      );
      expect(compactRecords).toHaveLength(1);
      expect(compactRecords[0]?.session?.id).toBe(sessionId);
      expect(compactRecords[0]?.session?.compacted).toBe(true);
      expect(compactRecords[0]?.compactUsage?.out).toBe(400);
      const resumed = lastOwnerSession(
        records,
        planOwnerSelector(
          architectureFlowForReason(runtime.configs.process, "relaunch", 1),
          MAIN_ARCHITECT,
        ),
      );
      expect(resumed?.compacted).toBe(true);

      // A second consult blocks after the architect again, on the session the
      // first compaction already compacted: the flow's exit must not compact
      // it a second time.
      harness.script(blockAfterArchitect("sneak-again"), {
        when: whenTurn({ step: "architect" }),
      });
      const second = await runBoundary(runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });
      expect(second.decision).toBe("blocked");
      expect(harness.compactions).toHaveLength(1);
      const after = await runtime.store.listRecords();
      expect(
        after.filter((record) => record.step === ARCHITECT_COMPACT_STEP),
      ).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("compacts the architect session when the sharing step dies before its settle", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n\n- alpha\n", "utf8");
      harness.script(
        (req, ctx) => {
          fs.appendFileSync(planPath, "\n## alpha\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "planned", decision: "continue" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }) },
      );
      let sharingSession: SessionRef | undefined;
      harness.script(
        (req) => {
          sharingSession = req.session;
          throw new Error("codereview harness died");
        },
        { when: whenTurn({ step: "codereview" }) },
      );

      await expect(
        runBoundary(runtime, { relaunch: false, launchReason: "relaunch" }),
      ).rejects.toThrow("codereview harness died");

      const records = await runtime.store.listRecords();
      const architect = records.find((record) => record.step === "architect");
      // The step died on the architect's own session, before its settle ran.
      const sessionId = sharingSession?.id;
      if (sessionId === undefined) {
        throw new Error("the sharing step resumed no session");
      }
      expect<string | undefined>(sessionId).toBe(architect?.session?.id);
      expect(harness.compactions.map((ref) => ref.id)).toEqual([sessionId]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);
});

describe("shipped architect flows", () => {
  it("add codereview after the architect on every reason but initial", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    try {
      const { configs } = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const ids = (reason: ArchitectReason, iteration: number) =>
        architectureFlowForReason(configs.process, reason, iteration).steps.map(
          (step) => step.id,
        );
      expect(ids("initial", 1)).toEqual(["architect", "planreview", "pm"]);
      for (const reason of [
        "concerns",
        "iteration-done",
        "steer",
        "relaunch",
      ] as const) {
        expect(ids(reason, 2)).toEqual([
          "architect",
          "codereview",
          "planreview",
          "pm",
        ]);
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 30_000);
});

describe("session: architect flow step schema", () => {
  it("rejects the step before the architect and on a built-in step", () => {
    const step = {
      id: "codereview",
      prompt: "codereview",
      alias: "architect",
      session: "architect",
    };
    expect(
      architectureFlowsSchema.safeParse([
        { when: ["initial"], steps: [step, { id: "architect" }, { id: "pm" }] },
      ]).success,
    ).toBe(false);
    expect(
      architectureFlowsSchema.safeParse([
        {
          when: ["initial"],
          steps: [{ id: "architect", session: "architect" }, { id: "pm" }],
        },
      ]).success,
    ).toBe(false);
    expect(
      architectureFlowsSchema.safeParse([
        { when: ["initial"], steps: [{ id: "architect" }, step, { id: "pm" }] },
      ]).success,
    ).toBe(true);
  });
});
