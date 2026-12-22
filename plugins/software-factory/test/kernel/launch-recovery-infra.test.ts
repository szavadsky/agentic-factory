import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { git } from "../../src/core/git/exec.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { runGoal } from "../../src/kernel/launch.js";
import { recoverOrInfra } from "../../src/kernel/launch-setup.js";
import { testPriceSource } from "../helpers/price-source.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { scriptInfraVerdict } from "./infra-turn-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

/** Moves `branch` to an orphan commit: it shares no ancestor with the base. */
function orphanBranch(repo: TmpRepo, branch: string): void {
  repo.git(["checkout", "--orphan", "orphan-tmp"]);
  repo.git(["commit", "-m", "orphan root"]);
  repo.git(["branch", "-f", branch, "orphan-tmp"]);
  repo.git(["checkout", "main"]);
  repo.git(["branch", "-D", "orphan-tmp"]);
}

describe("launch recovery exceptions reach the infra agent once", () => {
  it("an unrelated-history goal branch at launch recovery stops resumably with evidence", async () => {
    const { repo, goalDir, goal } = setupFlowRepo();
    try {
      const paths = resolveGoalPaths(loadConfigs(repo.dir), repo.dir, goal);
      orphanBranch(repo, paths.integrationBranch);
      const harness = new FakeHarness({ id: "fake" });
      const infra = { calls: 0, prompt: "" };
      scriptInfraVerdict(
        harness,
        goalDir,
        { verdict: "infra", handling: "stop" },
        infra,
      );

      const result = await runGoal({
        repo: repo.dir,
        goal,
        harnesses: { fake: harness },
        baseGates: false,
        priceSource: testPriceSource(repo.dir),
      });

      // The refused follow reached the agent once and the launch stopped
      // resumably instead of crashing into a retry.
      expect(result.iterations).toBe(0);
      expect(result.stop).toBe("infra");
      expect(infra.calls).toBe(1);
      expect(infra.prompt).toContain("refusing to merge unrelated histories");
      expect(infra.prompt).toContain("no shared ancestor");
      expect(infra.prompt).toContain("launch recovery");
      expect(result.cause).toContain("refusing to merge unrelated histories");
      expect(result.cause).toContain("infra agent: infra stop");
      const status = JSON.parse(
        fs.readFileSync(path.join(goalDir, "status.json"), "utf8"),
      ) as { stop?: { reason: string; cause?: string } };
      expect(status.stop?.reason).toBe("infra");
      expect(status.stop?.cause).toContain(
        "refusing to merge unrelated histories",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("a prescribed retry reruns launch recovery once after the agent's fix", async () => {
    const { repo, goalDir, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      orphanBranch(repo, "main");
      const infra = { calls: 0, prompt: "" };
      harness.script(
        async (req, ctx) => {
          infra.calls += 1;
          infra.prompt = promptWithFolder(req);
          // The fix: base becomes an ancestor of the goal branch.
          await git(req.cwd!, [
            "merge",
            "--allow-unrelated-histories",
            "--no-edit",
            "main",
          ]);
          fs.writeFileSync(
            path.join(goalDir, "infra.yaml"),
            yaml.stringify({
              gates: [],
              incident: { verdict: "infra", handling: "retry" },
            }),
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: "goal branch reconciled" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "infra" }) },
      );

      const recovered = await recoverOrInfra(
        runtime,
        { repo: repo.dir, goal },
        0,
      );

      // The retry ran recovery to completion: the launch continues to its
      // first iteration instead of stopping on the exception.
      expect(recovered).toBeUndefined();
      expect(infra.calls).toBe(1);
      expect(infra.prompt).toContain("refusing to merge unrelated histories");
      expect(infra.prompt).toContain("no shared ancestor");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("a throwing infra consult stops the launch resumably instead of crashing", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      orphanBranch(repo, "main");
      const infra = { calls: 0 };
      harness.script(
        () => {
          infra.calls += 1;
          throw new Error("harness exploded");
        },
        { when: whenTurn({ step: "infra" }) },
      );

      const result = await recoverOrInfra(runtime, { repo: repo.dir, goal }, 0);

      expect(result?.stop).toBe("infra");
      expect(infra.calls).toBe(1);
      expect(result?.cause).toContain("infra consult failed: harness exploded");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("a failed infra turn stops the launch resumably", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      orphanBranch(repo, "main");
      const infra = { calls: 0 };
      harness.script(
        (req) => {
          infra.calls += 1;
          return fakeTurnResult(req, {
            stop: { kind: "infra", cause: "crash", details: "infra died" },
          });
        },
        { when: whenTurn({ step: "infra" }) },
      );

      const result = await recoverOrInfra(runtime, { repo: repo.dir, goal }, 0);

      expect(result?.stop).toBe("infra");
      expect(infra.calls).toBe(1);
      expect(result?.cause).toContain(
        "infra turn failed: infra incident turn produced no outcome",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("a cancelled infra consult stops the launch resumably", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      orphanBranch(repo, "main");
      const infra = { calls: 0 };
      harness.script(
        (req) => {
          infra.calls += 1;
          return fakeTurnResult(req, { stop: { kind: "cancelled" } });
        },
        { when: whenTurn({ step: "infra" }) },
      );

      const result = await recoverOrInfra(runtime, { repo: repo.dir, goal }, 0);

      expect(result?.stop).toBe("infra");
      expect(infra.calls).toBe(1);
      expect(result?.cause).toContain("cancelled before a verdict");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("a second recovery failure after the prescribed retry stops resumably", async () => {
    const { repo, goalDir, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      orphanBranch(repo, "main");
      const infra = { calls: 0, prompt: "" };
      scriptInfraVerdict(
        harness,
        goalDir,
        { verdict: "infra", handling: "retry" },
        infra,
      );

      const result = await recoverOrInfra(runtime, { repo: repo.dir, goal }, 0);

      expect(result?.stop).toBe("infra");
      expect(infra.calls).toBe(1);
      expect(result?.cause).toContain(
        "failed again after the infra agent's infra retry",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);
});
