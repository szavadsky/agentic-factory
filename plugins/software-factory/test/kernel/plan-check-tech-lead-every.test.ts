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
import { TECH_LEAD_STEP } from "../../src/kernel/plan-check.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { task } from "./helpers.js";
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

/** A goal whose only task already merged: nothing is open for the tech lead. */
async function nothingOpenGoal(runtime: KernelRuntime): Promise<void> {
  await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
  await runtime.store.appendRecord(scriptMeta(1, "merge", { slug: "alpha" }), {
    ok: true,
    commit: "deadbeef",
  });
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "plan.md"),
    "# Plan\n\n- alpha — Alpha.\n",
    "utf8",
  );
}

/** The architect's terminal turn; the pack preparer uses its registered fallback. */
function scriptArchitectDone(harness: FakeHarness): void {
  harness.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
    return fakeTurnResult(req);
  });
}

/** The tech lead's clean report: a plan that still holds, no follow-up. */
function scriptCleanCheck(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "plan is complete",
          planCheck: { verdict: "architect", evidence: [], followUps: [] },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: TECH_LEAD_STEP }) },
  );
}

function registerTechLeadPrecedesArchitect(): void {
  it("nothing open → tech lead turn precedes the architect turn", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await nothingOpenGoal(runtime);
      scriptCleanCheck(harness);
      scriptArchitectDone(harness);

      const boundary = await runBoundary(runtime, {
        relaunch: false,
        iteration: 2,
      });
      expect(boundary.decision).toBe("done");
      const steps = harness.calls.map((call) => fakeTurnIdentity(call).step);
      const techLeadIdx = steps.indexOf(TECH_LEAD_STEP);
      const architectIdx = steps.indexOf("architect");
      expect(techLeadIdx).toBeGreaterThanOrEqual(0);
      expect(architectIdx).toBeGreaterThanOrEqual(0);
      expect(techLeadIdx).toBeLessThan(architectIdx);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerInfraTechLeadReason(): void {
  it("all tech lead tiers unavailable → records not run with reason, spends no round, architect proceeds", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      runtime.configs.run.onInfra = "stop";
      await nothingOpenGoal(runtime);
      scriptArchitectDone(harness);
      runtime.exhaustedPools.set("fake+fake-check", {
        resetAt: Date.now() + 60 * 60_000,
      });

      const boundary = await runBoundary(runtime, {
        relaunch: false,
        iteration: 2,
      });
      expect(boundary.decision).toBe("done");

      const records = await runtime.store.listRecords();
      const checkRecord = records.find(
        (r) => r.step === TECH_LEAD_STEP && r.endedAt,
      );
      expect(checkRecord).toBeDefined();
      const stop = checkRecord!.stop;
      expect(stop?.kind).toBe("infra");
      expect(stop?.kind === "infra" ? stop.cause : undefined).toBe(
        "unavailable",
      );
      expect(stop?.kind === "infra" ? stop.details : undefined).toContain(
        'alias "tech-lead" has no live tier',
      );

      const archSteps = harness.calls
        .map((call) => fakeTurnIdentity(call).step)
        .filter((step) => step === "architect");
      expect(archSteps).toHaveLength(1);
      const pack = await runtime.store.readFile(
        contextPackRelPath(boundary.iteration),
      );
      expect(pack).toContain("verdict not run");
      expect(pack).toContain('alias "tech-lead" has no live tier');
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerCleanTechLeadRecord(): void {
  it("tech lead with no findings writes a clean record", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await nothingOpenGoal(runtime);
      scriptCleanCheck(harness);
      scriptArchitectDone(harness);

      const boundary = await runBoundary(runtime, {
        relaunch: false,
        iteration: 2,
      });
      expect(boundary.decision).toBe("done");

      const pack = await runtime.store.readFile(
        contextPackRelPath(boundary.iteration),
      );
      expect(pack).toContain("## Plan check");
      expect(pack).toContain("verdict architect");

      const contextData = await runtime.store.readFile(
        `iterations/${boundary.iteration}/context-data.json`,
      );
      expect(contextData).toMatch(/records\/\d+-i\d+-techlead/);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

describe("tech lead every consult", () => {
  registerTechLeadPrecedesArchitect();
  registerInfraTechLeadReason();
  registerCleanTechLeadRecord();
});
