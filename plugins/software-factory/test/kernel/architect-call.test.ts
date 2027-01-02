import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { isBriefCall, pendingCall } from "../../src/kernel/architect-call.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { TECH_LEAD_STEP } from "../../src/kernel/plan-check.js";
import { PLAN_REVIEW_STEP } from "../../src/kernel/plan-review.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { rec, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const ALIASES = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  steward: { harness: "fake", model: "fake-steward" },
  "tech-lead": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

const CONSULT_FLOWS = [
  {
    when: ["initial", "concerns", "iteration-done", "steer", "relaunch"],
    steps: [
      {
        id: "codereview",
        prompt: "review-code",
        alias: "architect",
        role: "codereviewer",
      },
      {
        id: "deliveryreview",
        prompt: "review-delivery",
        alias: "architect",
        role: "deliveryreviewer",
      },
      { id: "architect" },
      { id: "planreview" },
      { id: "pm" },
    ],
  },
  { when: ["consult"], steps: [{ id: "architect" }, { id: "pm" }] },
];

const cleanCheck: FakeTurnHandler = (req, ctx) => {
  ctx.writeOutcome(
    outcome({
      summary: "plan stands",
      planCheck: {
        verdict: "progress",
        evidence: [],
        followUps: [],
        concerns: [],
      },
    }),
  );
  return fakeTurnResult(req);
};

function writeArchitectVarsPrompt(repoDir: string): void {
  for (const variant of ["initial", "resumed"]) {
    const dir = path.join(repoDir, `.factory/prompts/top/${variant}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "architect.md"),
      "FULL A=[{{ consult_ask_path }}]\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "architect-brief.md"),
      "BRIEF A=[{{ consult_ask_path }}]\n",
      "utf8",
    );
  }
}

async function appendExecutionReview(
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  consult: "none" | "brief" | "full",
  ask?: string,
): Promise<void> {
  await runtime.store.appendRecord(
    {
      iteration: 1,
      step: TECH_LEAD_STEP,
      round: 1,
      actor: "agent",
      alias: "tech-lead",
      planCheckOrigin: "execution-review",
    },
    {
      ok: true,
      outcome: outcome({
        summary: "reviewed",
        executionReview: {
          decisions: [],
          concerns: [],
          consult,
          ...(ask !== undefined ? { ask } : {}),
        },
      }),
    },
  );
}

function reviewRecord(
  seq: number,
  consult: "none" | "brief" | "full",
  ask?: string,
): StepRecord {
  return rec(seq, {
    slug: undefined,
    step: TECH_LEAD_STEP,
    planCheckOrigin: "execution-review",
    outcome: outcome({
      executionReview: {
        decisions: [],
        concerns: [],
        consult,
        ...(ask !== undefined ? { ask } : {}),
      },
    }),
  });
}

function architectRecord(
  seq: number,
  patch: Partial<StepRecord> = {},
): StepRecord {
  return rec(seq, {
    slug: undefined,
    step: "architect",
    launchReason: "initial",
    outcome: outcome({ decision: "continue" }),
    ...patch,
  });
}

describe("pendingCall", () => {
  const brief = reviewRecord(2, "brief", "which store?");

  it("is what the newest accepted review asks until an architect turn is accepted", () => {
    const call = {
      consult: "brief" as const,
      ask: "which store?",
      concerns: [],
    };
    const failed = architectRecord(3, {
      outcome: outcome({ status: "failed" }),
    });
    expect(pendingCall([])).toBeUndefined();
    expect(pendingCall([architectRecord(1), brief])).toEqual(call);
    expect(pendingCall([brief, failed])).toEqual(call);
    expect(pendingCall([brief, architectRecord(3)])).toBeUndefined();
    expect(pendingCall([brief, reviewRecord(3, "none")])).toBeUndefined();
  });

  it("is brief only when asked so, after a full consult, with a flow for it and no active epic", () => {
    const isBrief = (
      opts: {
        records?: StepRecord[];
        flows?: typeof CONSULT_FLOWS;
        epics?: Record<string, { tasks: string[]; done: boolean }>;
      } = {},
    ): boolean => {
      const records = [...(opts.records ?? [architectRecord(1)]), brief];
      return isBriefCall(pendingCall(records)!, {
        records,
        runtime: {
          configs: {
            process: {
              architecture: { flows: opts.flows ?? CONSULT_FLOWS },
            },
          },
        },
        state: { epics: opts.epics ?? {} },
      } as unknown as Parameters<typeof isBriefCall>[1]);
    };
    const asked = reviewRecord(2, "full", "which store?");
    expect(isBrief()).toBe(true);
    expect(isBrief({ epics: { shop: { tasks: [], done: true } } })).toBe(true);
    expect(isBrief({ epics: { shop: { tasks: [], done: false } } })).toBe(
      false,
    );
    expect(isBrief({ flows: CONSULT_FLOWS.slice(0, 1) })).toBe(false);
    expect(
      isBrief({ records: [architectRecord(1, { launchReason: "consult" })] }),
    ).toBe(false);
    expect(
      isBriefCall(pendingCall([asked])!, {
        records: [asked],
      } as unknown as Parameters<typeof isBriefCall>[1]),
    ).toBe(false);
  });
});

describe("pending architect call consult", () => {
  async function consultRuntime(opts: {
    consult: "none" | "brief" | "full";
    ask?: string;
    onHold?: string;
    urgent?: boolean;
    blocked?: boolean;
  }) {
    const { repo, goal } = setupFlowRepo({
      aliases: ALIASES,
      process: { architecture: { flows: CONSULT_FLOWS } },
    });
    writeArchitectVarsPrompt(repo.dir);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    await writeTask(
      runtime,
      task("alpha", {
        scope: ["alpha.txt"],
        ...(opts.blocked ? { deps: ["missing"] } : {}),
        ...(opts.onHold !== undefined ? { onHold: opts.onHold } : {}),
      }),
    );
    fs.writeFileSync(
      path.join(runtime.store.goalDir, "plan.md"),
      "# Plan\n\n- alpha — Alpha.\n",
      "utf8",
    );
    if (opts.consult !== "none")
      await appendExecutionReview(runtime, opts.consult, opts.ask);
    if (opts.urgent) {
      await postSteer(
        runtime.store,
        "s1",
        "---\nurgent: true\n---\nRuling needed.\n",
      );
    }
    return { repo, harness, runtime };
  }

  function scriptArchitectContinue(
    harness: FakeHarness,
    runtime: Awaited<ReturnType<typeof makeRuntime>>,
    capture: (prompt: string) => void,
  ): void {
    harness.script(
      (req, ctx) => {
        capture(promptWithFolder(req));
        fs.appendFileSync(
          path.join(runtime.store.goalDir, "plan.md"),
          "\n## ruling\n",
          "utf8",
        );
        ctx.writeOutcome(outcome({ summary: "settled", decision: "continue" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "architect" }) },
    );
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "nothing to file" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "pm" }) },
    );
  }

  it("runs the configured brief flow for a brief call with no plan check turn", async () => {
    const ask = "which store should alpha use?";
    const { repo, harness, runtime } = await consultRuntime({
      consult: "brief",
      ask,
      onHold: "which store?",
    });
    try {
      let architectPrompt = "";
      scriptArchitectContinue(harness, runtime, (prompt) => {
        architectPrompt = prompt;
      });
      const boundary = await runBoundary(runtime, { relaunch: false });
      const records = await runtime.store.listRecords();
      const steps = harness.calls.map((call) => fakeTurnIdentity(call).step);

      expect(boundary.decision).toBe("continue");
      expect(
        records.filter(
          (r) =>
            r.step === TECH_LEAD_STEP &&
            r.planCheckOrigin !== "execution-review",
        ),
      ).toHaveLength(0);
      expect(records.find((r) => r.step === "architect")?.launchReason).toBe(
        "consult",
      );
      expect(steps).toContain("architect");
      expect(steps).toContain("pm");
      expect(steps).not.toContain(PLAN_REVIEW_STEP);
      expect(architectPrompt).toContain("BRIEF");
      expect(architectPrompt).toContain(ask);
      expect(architectPrompt).toContain("which store?");
      expect(architectPrompt).toContain(
        "## steps/architect/context/consult_ask.md",
      );
      expect(pendingCall(records)).toBeUndefined();
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("runs the forced status check before a full call and still carries the ask", async () => {
    const ask = "should the report be merged into the plan?";
    const { repo, harness, runtime } = await consultRuntime({
      consult: "full",
      ask,
      onHold: "merge or separate?",
    });
    try {
      let architectPrompt = "";
      harness.script(cleanCheck, { when: whenTurn({ step: TECH_LEAD_STEP }) });
      scriptArchitectContinue(harness, runtime, (prompt) => {
        architectPrompt = prompt;
      });
      await runBoundary(runtime, { relaunch: false });
      const records = await runtime.store.listRecords();
      const checks = records.filter(
        (r) =>
          r.step === TECH_LEAD_STEP && r.planCheckOrigin !== "execution-review",
      );
      const steps = harness.calls.map((call) => fakeTurnIdentity(call).step);

      expect(checks).toHaveLength(1);
      expect(checks[0]?.planCheckOrigin).toBe("forced");
      expect(records.find((r) => r.step === "architect")?.launchReason).toBe(
        "concerns",
      );
      expect(steps).toContain(PLAN_REVIEW_STEP);
      expect(architectPrompt).toContain("FULL");
      expect(architectPrompt).toContain(ask);
      expect(architectPrompt).toContain("merge or separate?");
      expect(architectPrompt).toContain(
        "## steps/architect/context/consult_ask.md",
      );
      expect(pendingCall(records)).toBeUndefined();
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("lets a steer for the architect win, clears the call, and still shows the ask", async () => {
    const ask = "which store should alpha use?";
    const { repo, harness, runtime } = await consultRuntime({
      consult: "brief",
      ask,
      onHold: "which store?",
      urgent: true,
    });
    try {
      let architectPrompt = "";
      harness.script(cleanCheck, { when: whenTurn({ step: TECH_LEAD_STEP }) });
      harness.script(
        (req, ctx) => {
          architectPrompt = promptWithFolder(req);
          ctx.writeOutcome(outcome({ summary: "ruled", decision: "done" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }) },
      );
      await runBoundary(runtime, { relaunch: false });
      const records = await runtime.store.listRecords();

      expect(records.find((r) => r.step === "architect")?.launchReason).toBe(
        "steer",
      );
      expect(architectPrompt).toContain("FULL");
      expect(architectPrompt).toContain(ask);
      expect(architectPrompt).toContain("which store?");
      expect(pendingCall(records)).toBeUndefined();
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("passes an empty ask without a call", async () => {
    const { repo, harness, runtime } = await consultRuntime({
      consult: "none",
      blocked: true,
    });
    try {
      let architectPrompt = "";
      harness.script(cleanCheck, { when: whenTurn({ step: TECH_LEAD_STEP }) });
      harness.script(
        (req, ctx) => {
          architectPrompt = promptWithFolder(req);
          ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }) },
      );
      await runBoundary(runtime, { relaunch: false });
      expect(architectPrompt).toContain("FULL A=[]");
      expect(architectPrompt).not.toContain(
        "steps/architect/context/consult_ask.md",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
