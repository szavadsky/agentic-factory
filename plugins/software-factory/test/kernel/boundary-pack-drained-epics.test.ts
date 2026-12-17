import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { makeCause } from "../../src/kernel/cause.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("boundary drained epic plan checks", () => {
  it("lists each drained epic's latest report beside the goal's own check", async () => {
    const { repo, goal } = setupFlowRepo({ limits: { planCheckRounds: 1 } });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "# Plan\n\n- alpha\n",
        "utf8",
      );
      const seedCheck = (
        architect: string | undefined,
        verdict: "progress" | "architect",
        item: string,
        evidence: string,
      ) =>
        runtime.store.appendRecord(
          {
            iteration: 1,
            step: "plancheck",
            round: 1,
            actor: "agent",
            ...(architect ? { architect } : {}),
          },
          {
            stop: { kind: "done" },
            outcome: {
              ...outcome({
                summary: "checked",
                planCheck: {
                  verdict,
                  evidence: [{ item, status: "done", evidence }],
                  followUps: [],
                },
              }),
              status: "done",
            },
          },
        );
      await seedCheck(undefined, "progress", "plan", "goal holds");
      await seedCheck(
        "alpha",
        "architect",
        "alpha.build",
        "no gate covers alpha",
      );
      // A second alpha report: the pack must show only the newer one.
      await seedCheck(
        "alpha",
        "progress",
        "alpha.build",
        "gate covers alpha now",
      );
      await seedCheck("beta", "progress", "beta.build", "gate covers beta");
      // Gamma has a check but did not drain: the pack must not list it.
      await seedCheck("gamma", "architect", "gamma.build", "gamma report");
      harness.script(
        (req, ctx) => {
          fs.appendFileSync(
            path.join(runtime.store.goalDir, "plan.md"),
            "\n## next\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({ summary: "consulted", decision: "continue" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "no tasks" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "checked",
              planCheck: {
                verdict: "progress",
                evidence: [
                  { item: "plan", status: "done", evidence: "goal holds" },
                ],
                followUps: [],
              },
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "plancheck" }) },
      );

      const boundary = await runBoundary(runtime, {
        relaunch: false,
        iteration: 2,
        digest: false,
        drainedEpics: [
          { epic: "alpha", cause: makeCause("steer", "s1 marked urgent") },
          { epic: "beta", cause: makeCause("steer", "s3 marked urgent") },
        ],
      });
      expect(boundary.decision).toBe("continue");
      const packPath = path.join(runtime.store.goalDir, contextPackRelPath(2));
      const pack = fs.readFileSync(packPath, "utf8");
      expect(pack).toContain("- iteration 1, verdict progress");
      expect(pack).toContain(
        "- epic `alpha` drained: steer: s1 marked urgent\n  - iteration 1, verdict progress",
      );
      expect(pack).toContain(
        "- epic `beta` drained: steer: s3 marked urgent\n  - iteration 1, verdict progress",
      );
      expect(pack).toMatch(/record: records\/\d+-i1-plancheck/);
      expect(pack).not.toContain("goal holds");
      expect(pack).not.toContain("gate covers alpha now");
      expect(pack).not.toContain("gate covers beta");
      expect(pack).not.toContain("gamma report");
      expect(pack).not.toContain("no gate covers alpha");
      const contextData = fs.readFileSync(
        path.join(path.dirname(packPath), "context-data.json"),
        "utf8",
      );
      expect(contextData).toContain("goal holds");
      expect(contextData).toContain("gate covers alpha now");
      expect(contextData).toContain("gate covers beta");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
