/**
 * Pins the reviews-not-run branches with no other permanent test: an
 * architect return outage is recorded as not run without blocking the PM, and
 * a logged-out owner-only fault ends the consult at once on the plan-review,
 * architect-return and custom-step turns.
 */
import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { logger } from "../../src/core/logger.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { ownerOnlyFault } from "../../src/kernel/owner-only-faults.js";
import {
  PLAN_RETURN_STEP,
  PLAN_REVIEW_STEP,
} from "../../src/kernel/plan-review.js";
import { causeText } from "./helpers.js";
import {
  ALIASES,
  FINDINGS,
  PLAN_REVIEW_FLOW,
  installReviewInputs,
  reviewed,
} from "./plan-review-fixtures.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function loggedOutStop(req: Parameters<FakeHarness["turn"]>[0]) {
  return fakeTurnResult(req, {
    stop: {
      kind: "infra",
      cause: "auth",
      details: "logged out; please log in again",
    },
  });
}

function scriptArchitect(harness: FakeHarness, planPath: string): void {
  harness.script(
    (req, ctx) => {
      fs.appendFileSync(planPath, "\n## alpha\n", "utf8");
      ctx.writeOutcome(
        outcome({ summary: "planned alpha", decision: "continue" }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
}

function scriptReviewerFindings(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(reviewed("reviewed", FINDINGS));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: PLAN_REVIEW_STEP }) },
  );
}

function scriptPm(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
}

/** A boundary flow of architect, plan review and PM over one goal plan. */
async function reviewFlowRepo() {
  const { repo, goal } = setupFlowRepo({
    aliases: ALIASES,
    onInfra: "stop",
    process: { architecture: { flows: [PLAN_REVIEW_FLOW] } },
  });
  installReviewInputs(repo);
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const planPath = path.join(runtime.store.goalDir, "plan.md");
  fs.writeFileSync(planPath, "# Plan\n\n- alpha\n", "utf8");
  return { repo, harness, runtime, planPath };
}

describe("architect return outage", () => {
  it("records the return as not run and still runs the PM", async () => {
    const { repo, harness, runtime, planPath } = await reviewFlowRepo();
    try {
      scriptArchitect(harness, planPath);
      scriptReviewerFindings(harness);
      harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: whenTurn({ step: PLAN_RETURN_STEP }), fallback: true },
      );
      scriptPm(harness);

      const boundary = await runBoundary(runtime, { relaunch: false });

      expect(boundary.decision).toBe("continue");
      expect(boundary.stop).toBeUndefined();
      const records = await runtime.store.listRecords();
      expect(
        records.some(
          (record) => record.step === "pm" && record.actor === "agent",
        ),
      ).toBe(true);
      expect(
        records.some(
          (record) =>
            record.step === PLAN_RETURN_STEP &&
            record.actor === "agent" &&
            record.stop?.kind === "infra",
        ),
      ).toBe(true);
      const notRun = records.find(
        (record) =>
          record.step === PLAN_RETURN_STEP && record.actor === "script",
      );
      expect(notRun?.ok).toBe(false);
      expect(causeText(notRun?.cause)).toContain("not run");
      expect(causeText(notRun?.cause)).toContain(
        "architect return stopped on infrastructure: quota",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("owner-only faults on review turns", () => {
  it("blocks the consult when every plan-reviewer leg is logged out", async () => {
    const { repo, harness, runtime, planPath } = await reviewFlowRepo();
    const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
    try {
      scriptArchitect(harness, planPath);
      harness.script(loggedOutStop, {
        when: whenTurn({ step: PLAN_REVIEW_STEP }),
      });

      const boundary = await runBoundary(runtime, { relaunch: false });

      expect(boundary.decision).toBe("blocked");
      const fault = ownerOnlyFault(runtime);
      expect(fault?.kind).toBe("auth-logged-out");
      expect(fault?.target).toBe("plan-reviewer");
      expect(boundary.stop).toEqual({
        cause: "unavailable",
        details: fault!.message,
      });
      expect(boundary.cause).toContain(
        `plan review stopped on infrastructure: unavailable: ${fault!.message}`,
      );
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const records = await runtime.store.listRecords();
      const notRun = records.find(
        (record) =>
          record.step === PLAN_REVIEW_STEP && record.actor === "script",
      );
      expect(notRun?.ok).toBe(false);
      expect(causeText(notRun?.cause)).toContain(
        `not run: plan review by plan-reviewer stopped: ${fault!.message}`,
      );
      expect(
        records.some(
          (record) => record.step === "pm" && record.actor === "agent",
        ),
      ).toBe(false);
    } finally {
      errorSpy.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("blocks the consult when every architect leg is logged out on the return", async () => {
    const { repo, harness, runtime, planPath } = await reviewFlowRepo();
    const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
    try {
      scriptArchitect(harness, planPath);
      scriptReviewerFindings(harness);
      harness.script(loggedOutStop, {
        when: whenTurn({ step: PLAN_RETURN_STEP }),
        fallback: true,
      });

      const boundary = await runBoundary(runtime, { relaunch: false });

      expect(boundary.decision).toBe("blocked");
      const fault = ownerOnlyFault(runtime);
      expect(fault?.kind).toBe("auth-logged-out");
      expect(fault?.target).toBe("architect");
      expect(boundary.stop).toEqual({
        cause: "unavailable",
        details: fault!.message,
      });
      expect(boundary.cause).toContain(
        `plan review stopped on infrastructure: unavailable: ${fault!.message}`,
      );
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const records = await runtime.store.listRecords();
      const notRun = records.find(
        (record) =>
          record.step === PLAN_RETURN_STEP && record.actor === "script",
      );
      expect(notRun?.ok).toBe(false);
      expect(causeText(notRun?.cause)).toBe(`not run: ${fault!.message}`);
      expect(
        records.some(
          (record) => record.step === "pm" && record.actor === "agent",
        ),
      ).toBe(false);
    } finally {
      errorSpy.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("blocks the consult when every leg of a custom step is logged out", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: ALIASES,
      onInfra: "stop",
      process: {
        architecture: {
          flows: [
            {
              when: ["initial"],
              steps: [
                { id: "codereview", prompt: "review-code", alias: "reviewer" },
                { id: "architect" },
                { id: "pm" },
              ],
            },
          ],
        },
      },
    });
    const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n\n- alpha\n", "utf8");
      harness.script(loggedOutStop, {
        when: whenTurn({ step: "codereview" }),
      });

      const boundary = await runBoundary(runtime, { relaunch: false });

      expect(boundary.decision).toBe("blocked");
      const fault = ownerOnlyFault(runtime);
      expect(fault?.kind).toBe("auth-logged-out");
      expect(fault?.target).toBe("reviewer");
      expect(boundary.stop).toEqual({
        cause: "unavailable",
        details: fault!.message,
      });
      expect(boundary.cause).toBe(
        `codereview turn stopped on infrastructure: unavailable: ${fault!.message}`,
      );
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const records = await runtime.store.listRecords();
      expect(
        records.some(
          (record) => record.step === "codereview" && record.actor === "script",
        ),
      ).toBe(false);
      expect(
        records.some(
          (record) => record.step === "architect" && record.actor === "agent",
        ),
      ).toBe(false);
    } finally {
      errorSpy.mockRestore();
      cleanupFlowRepo(repo);
    }
  });
});
