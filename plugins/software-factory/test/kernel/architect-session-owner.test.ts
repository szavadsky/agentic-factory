import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { planOwnerSelector } from "../../src/kernel/architect-session.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { TECH_LEAD_STEP } from "../../src/kernel/plan-check.js";
import type { ArchitectureFlow, StepRecord } from "../../src/kernel/types.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function flow(session: boolean): ArchitectureFlow {
  return {
    when: ["initial"],
    steps: [
      { id: "architect" },
      {
        id: "review",
        prompt: "p",
        alias: "a",
        ...(session ? { session } : {}),
      },
    ],
  } as ArchitectureFlow;
}

const reviewRecord = { step: "review" } as StepRecord;

describe("planOwnerSelector scopes sharing steps to the running flow", () => {
  it("one step id shares in one flow and starts fresh in another", () => {
    expect(planOwnerSelector(flow(true), undefined)(reviewRecord)).toBe(true);
    expect(planOwnerSelector(flow(false), undefined)(reviewRecord)).toBe(false);
  });

  it("selects only the architect turns without a running flow", () => {
    const select = planOwnerSelector(undefined, undefined);
    expect(select(reviewRecord)).toBe(false);
    expect(select({ step: "architect" } as StepRecord)).toBe(true);
  });
});

describe("architect consult session", () => {
  it("continues the previous architect session for a brief consult", async () => {
    const { repo, goal } = setupFlowRepo({
      process: {
        architecture: {
          flows: [
            {
              when: [
                "initial",
                "concerns",
                "iteration-done",
                "steer",
                "relaunch",
              ],
              steps: [{ id: "architect" }, { id: "pm" }],
            },
            {
              when: ["consult"],
              steps: [{ id: "architect" }, { id: "pm" }],
            },
          ],
        },
        freshSessionWhen: {
          architect: [{ newIteration: true, reason: "initial" }],
        },
      },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(
        runtime,
        task("alpha", { deps: ["missing"], scope: ["alpha.txt"] }),
      );
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "# Plan\n\n## alpha\nDo alpha.\n",
        "utf8",
      );
      harness.script(
        (req, ctx) => {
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
        },
        { when: whenTurn({ step: TECH_LEAD_STEP }) },
      );
      harness.script(
        (req, ctx) => {
          fs.appendFileSync(
            path.join(runtime.store.goalDir, "plan.md"),
            "\n## one\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({ summary: "planned", decision: "continue" }),
          );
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
      await runBoundary(runtime, { relaunch: false });
      const first = (await runtime.store.listRecords()).find(
        (record) => record.step === "architect",
      );
      expect(first?.launchReason).toBe("initial");
      expect(first?.session).toBeDefined();

      await runtime.store.appendRecord(
        {
          iteration: 1,
          step: TECH_LEAD_STEP,
          round: 1,
          actor: "agent",
          planCheckOrigin: "execution-review",
        },
        {
          ok: true,
          outcome: outcome({
            summary: "reviewed",
            executionReview: {
              decisions: [],
              concerns: [],
              consult: "brief",
              ask: "which store?",
            },
          }),
        },
      );
      let resumedSession: string | undefined;
      harness.script(
        (req, ctx) => {
          resumedSession = req.session?.id;
          ctx.writeOutcome(outcome({ summary: "ruled", decision: "done" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }) },
      );
      await runBoundary(runtime, { relaunch: false });
      const architects = (await runtime.store.listRecords()).filter(
        (record) => record.step === "architect",
      );
      expect(architects).toHaveLength(2);
      expect(architects[1]?.launchReason).toBe("consult");
      expect(resumedSession).toBe(first?.session?.id);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
