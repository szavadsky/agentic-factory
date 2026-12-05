import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import type { DrainedEpic } from "../../src/kernel/dispatch-types.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { renderTaskFile } from "../../src/kernel/tasks.js";
import { cause, task } from "./helpers.js";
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
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

/**
 * A forced consult with a checker that wants progress: the checker runs once
 * status-only, dispatches no follow-up, and the architect still consults. The
 * checker's prompt carries no intent-trace instruction, and its status reaches
 * the architect through the pack.
 */
async function expectForcedStatusOnly(opts: {
  urgent: boolean;
  relaunch: boolean;
  drainedEpics?: DrainedEpic[];
}): Promise<void> {
  const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
  try {
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
    await runtime.store.appendRecord(
      scriptMeta(1, "park", { slug: "beta", round: 1, revision: 0 }),
      { ok: true, cause: cause("failed: runner crashed mid-turn") },
    );
    fs.writeFileSync(
      path.join(runtime.store.goalDir, "plan.md"),
      "# Plan\n\n- beta — Beta.\n",
      "utf8",
    );
    if (opts.urgent) {
      await postSteer(
        runtime.store,
        "s-urg",
        "---\nurgent: true\n---\nStop and consult now.\n",
      );
    }

    let checkerPrompt = "";
    harness.script(
      (req, ctx) => {
        checkerPrompt = req.prompt ?? "";
        ctx.writeOutcome(
          outcome({
            summary: "beta can continue",
            planCheck: {
              verdict: "progress",
              evidence: [],
              followUps: [
                { kind: "replace", slug: "beta", reason: "mechanical park" },
              ],
            },
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: PLAN_CHECK_STEP }) },
    );
    harness.script(
      (req, ctx) => {
        if ((req.prompt ?? "").includes("mechanical park")) {
          fs.writeFileSync(
            path.join(runtime.store.tasksDir, "beta-2.md"),
            renderTaskFile(
              task("beta-2", {
                scope: ["beta.txt"],
                source: "plan-check: 1",
              }),
            ),
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              summary: "continued beta",
              planCheckRoutes: [
                {
                  slug: "beta",
                  action: "continue",
                  reason: "mechanical park",
                },
              ],
            }),
          );
        } else {
          ctx.writeOutcome(outcome({ summary: "nothing to file" }));
        }
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "pm" }) },
    );
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "architect" }) },
    );

    const boundary = await runBoundary(runtime, {
      relaunch: opts.relaunch,
      iteration: 1,
      ...(opts.drainedEpics ? { drainedEpics: opts.drainedEpics } : {}),
    });

    expect(boundary.decision).toBe("done");
    expect(
      harness.calls.filter(
        (call) => fakeTurnIdentity(call).step === PLAN_CHECK_STEP,
      ),
    ).toHaveLength(1);
    expect(
      harness.calls.filter(
        (call) => fakeTurnIdentity(call).step === "architect",
      ),
    ).toHaveLength(1);
    expect(
      harness.calls.filter(
        (call) =>
          fakeTurnIdentity(call).step === "pm" &&
          (call.prompt ?? "").includes("mechanical park"),
      ),
    ).toHaveLength(0);
    expect(fs.existsSync(path.join(runtime.store.tasksDir, "beta-2.md"))).toBe(
      false,
    );
    expect(checkerPrompt).not.toContain("Read the intent");
    expect(checkerPrompt).not.toContain("Trace every requirement");
    expect(checkerPrompt).not.toContain("no plan item");
    expect(checkerPrompt).toContain("Trace every plan item");
    const pack = await runtime.store.readFile(
      contextPackRelPath(boundary.iteration),
    );
    expect(pack).toContain("verdict progress");
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("plan checker forced consult", () => {
  it("urgent steer runs the checker once status-only before the consult", async () => {
    await expectForcedStatusOnly({ urgent: true, relaunch: false });
  }, 90_000);

  it("relaunch runs the checker once status-only before the consult", async () => {
    await expectForcedStatusOnly({ urgent: false, relaunch: true });
  }, 90_000);

  it("drained escalation runs the checker once status-only before the consult", async () => {
    await expectForcedStatusOnly({
      urgent: false,
      relaunch: false,
      drainedEpics: [
        { epic: "alpha", cause: cause("steer: s1 marked urgent") },
      ],
    });
  }, 90_000);
});
