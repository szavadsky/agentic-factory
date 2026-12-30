import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import {
  launchFolderPath,
  launchIdentityFor,
  legacyLaunchFoldersRoot,
} from "../../src/kernel/agent/launch-folder.js";
import {
  reclaimTaskTree,
  sweepWorktrees,
  taskWorktreesRoot,
} from "../../src/kernel/worktree.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { runGoal } from "../../src/kernel/launch.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { testPriceSource } from "../helpers/price-source.js";
import {
  type E2EGoal,
  makeGoal,
  simpleTask,
  writeTask as writeGoalTask,
  writePlan,
} from "./e2e-helpers.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import { terminalRecord } from "./drive-action.js";
import { task } from "./helpers.js";
import {
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function goalPaths(goal: E2EGoal) {
  return resolveGoalPaths(loadConfigs(goal.repo.dir), goal.repo.dir, "demo");
}

describe("mid-run and goal-end launch folder reclaim in runGoal", () => {
  it("reclaims a merged task folder mid-launch, keeps parked folder, and reclaims architect folder at goal end", async () => {
    const goal = makeGoal();
    const observed: {
      alpha?: boolean;
      beta?: boolean;
      architect?: boolean;
    } = {};
    writePlan(
      goal.goalDir,
      "# Milestone 1\n\n## alpha\nCreate alpha.txt.\nDone when: alpha.txt exists.\n\n" +
        "## beta\nCreate beta.txt.\nDone when: beta.txt exists.\n",
    );
    writeGoalTask(
      goal.goalDir,
      simpleTask("alpha", "alpha.txt", { flow: "just-implement" }),
    );
    writeGoalTask(
      goal.goalDir,
      simpleTask("beta", "beta.txt", { flow: "just-implement" }),
    );
    const paths = goalPaths(goal);
    const alphaFolder = launchFolderPath(
      taskWorktreesRoot({ paths }, "alpha"),
      {
        kind: "task",
        goal: "demo",
        slug: "alpha",
        step: "implement",
      },
    );
    const betaFolder = launchFolderPath(taskWorktreesRoot({ paths }, "beta"), {
      kind: "task",
      goal: "demo",
      slug: "beta",
      step: "implement",
    });
    const architectFolder = launchFolderPath(paths.goalCheckout, {
      kind: "architect",
      goal: "demo",
      owner: "main",
    });
    const harness = new FakeHarness({ id: "fake" });
    harness.script(
      (req, ctx) => {
        observed.alpha = fs.existsSync(alphaFolder);
        observed.beta = fs.existsSync(betaFolder);
        observed.architect = fs.existsSync(architectFolder);
        const manifest = parseYaml(
          fs.readFileSync(path.join(architectFolder, "manifest.yaml"), "utf8"),
        ) as { identity?: { kind?: string } };
        expect(manifest.identity?.kind).toBe("architect");
        ctx.writeOutcome(
          outcome({ summary: "architect done", decision: "done" }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "architect" }), fallback: true },
    );
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "plan check ok",
            planCheck: { verdict: "progress", evidence: [], followUps: [] },
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: PLAN_CHECK_STEP }), fallback: true },
    );
    harness.script(
      (req, ctx) => {
        fs.writeFileSync(
          path.join(req.cwd!, "alpha.txt"),
          "alpha.txt\n",
          "utf8",
        );
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "alpha done",
            changeSummary: "add alpha.txt",
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug: "alpha", step: "implement" }) },
    );
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: {
              ending: "no-commit",
              why: "blocked",
              note: "beta needs an input",
            },
            summary: "beta needs an input",
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug: "beta", step: "implement" }) },
    );
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "left beta parked",
            stallRoutes: [
              { slug: "beta", action: "leave", reason: "left for later" },
            ],
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "pm" }), fallback: true },
    );

    const result = await runGoal({
      repo: goal.repo.dir,
      goal: "demo",
      iterations: 2,
      harnesses: { fake: withKernelRoleFallbacks(harness) },
      baseGates: false,
      priceSource: testPriceSource(goal.repo.dir),
    });

    expect(result.stop).toBe("done");
    expect(result.state.tasks.alpha!.status).toBe("merged");
    expect(result.state.tasks.beta!.status).toBe("parked");
    expect(observed.alpha).toBe(false);
    expect(observed.beta).toBe(true);
    expect(observed.architect).toBe(true);
    expect(fs.existsSync(alphaFolder)).toBe(false);
    expect(fs.existsSync(architectFolder)).toBe(false);
    expect(fs.existsSync(betaFolder)).toBe(true);
    expect(
      goal.repo.git([
        "rev-parse",
        "--verify",
        "--quiet",
        "refs/heads/factory-task/demo/beta",
      ]).code,
    ).toBe(0);
  });

  it("still sweeps legacy launch folders sitting beside worktrees under worktreeRoot/.folders", async () => {
    const { repo, goal } = setupFlowRepo({ goal: "legacy-folder-sweep" });
    const runtime = await makeRuntime(repo, goal, {});
    const legacyRoot = path.dirname(legacyLaunchFoldersRoot(runtime.paths));

    const writeLegacy = (identity: ReturnType<typeof launchIdentityFor>) => {
      const folder = launchFolderPath(legacyRoot, identity);
      fs.mkdirSync(path.join(folder, "steps"), { recursive: true });
      fs.writeFileSync(
        path.join(folder, "manifest.yaml"),
        stringifyYaml({ version: 1, identity }),
      );
      return folder;
    };

    const mergedLegacy = writeLegacy({
      kind: "task",
      goal,
      slug: "merged",
      step: "implement",
    });
    const parkedLegacy = writeLegacy({
      kind: "task",
      goal,
      slug: "parked",
      step: "implement",
    });
    const architectLegacy = writeLegacy({
      kind: "architect",
      goal,
      owner: "main",
    });

    await writeTask(runtime, task("merged"));
    await terminalRecord(runtime, "merged", "merge");
    await writeTask(runtime, task("parked"));
    await terminalRecord(runtime, "parked", "park");

    await reclaimTaskTree(runtime, "merged");
    expect(fs.existsSync(mergedLegacy)).toBe(false);
    expect(fs.existsSync(parkedLegacy)).toBe(true);
    expect(fs.existsSync(architectLegacy)).toBe(true);

    await runtime.store.records.append(
      { iteration: 1, step: "architect", round: 1, actor: "agent" },
      { outcome: outcome({ summary: "goal met", decision: "done" }) },
    );
    await sweepWorktrees(runtime);
    expect(fs.existsSync(architectLegacy)).toBe(false);
    expect(fs.existsSync(parkedLegacy)).toBe(true);
  });
});
