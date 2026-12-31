import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { ensureLaunchFoldersExcluded } from "../../src/kernel/agent/launch-folder-store.js";
import { snapshotPlan } from "../../src/kernel/architect-session.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";
import {
  folderFiles,
  folderOf,
  implementerVars,
  large,
  outcomePathIn,
} from "./launch-folder-helpers.js";

function isInsideDir(dir: string, target: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

describe("launch folder inside confined working directory", () => {
  it("completes a task turn, a resumed turn and an architect turn strictly inside cwd without polluting git or plan snapshots", async () => {
    const repo = createTmpRepo();
    const artifacts = makeTmp("factory-confined-artifacts-");
    const worktrees = makeTmp("factory-confined-wt-");
    const taskWt = path.join(worktrees, "goal-tasks", "a");
    const goalCheckout = path.join(worktrees, "goal");
    repo.createWorktree("factory-task/goal/a", taskWt);
    repo.createWorktree("factory/goal", goalCheckout);

    const fake = new FakeHarness({ id: "fake" });
    const runtime = runtimeFor(fake, artifacts);
    runtime.paths.repoRoot = repo.dir;
    runtime.paths.worktreeRoot = worktrees;
    runtime.paths.goalCheckout = goalCheckout;
    await runtime.store.ensureLayout();
    const planPath = path.join(runtime.paths.goalDir, "plan.md");
    fs.writeFileSync(planPath, "# Plan\n");
    const planBefore = snapshotPlan(planPath);

    const deliverConfined = (summary: string, extra: Record<string, unknown>) =>
      fake.script((req) => {
        const cwd = req.cwd!;
        const folder = folderOf(req.prompt);
        const outcomeFile = outcomePathIn(req.prompt);
        expect(isInsideDir(cwd, folder)).toBe(true);
        expect(isInsideDir(cwd, outcomeFile)).toBe(true);
        const manifest = parseYaml(
          fs.readFileSync(path.join(folder, "manifest.yaml"), "utf8"),
        ) as { outcome_path: string; validation: { script: string } };
        expect(manifest.outcome_path).toBe(outcomeFile);
        expect(
          isInsideDir(cwd, path.join(folder, manifest.validation.script)),
        ).toBe(true);
        fs.mkdirSync(path.dirname(outcomeFile), { recursive: true });
        fs.writeFileSync(
          outcomeFile,
          JSON.stringify({ summary, concerns: [], forward: [], ...extra }),
        );
        return fakeTurnResult(req);
      });

    deliverConfined("task turn done", { ending: { ending: "integrate" } });
    const first = await runAgentTurn(runtime, {
      target: resolveTurn(runtime, "implementer", "implementer"),
      cwd: taskWt,
      meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
      vars: {
        ...implementerVars,
        task_path: path.join(runtime.paths.goalDir, "tasks", "a.md"),
        worktree: taskWt,
        findings: large("CONFINED"),
      },
      expectation: "any",
      repairTurns: 0,
    });
    const firstFolder = folderOf(fake.calls[0]!.prompt);
    expect(first.outcome?.summary).toBe("task turn done");
    expect(
      repo.git(["-C", taskWt, "status", "--porcelain"]).stdout.trim(),
    ).toBe("");
    repo.git(["-C", taskWt, "add", "-A"]);
    expect(
      repo.git(["-C", taskWt, "diff", "--cached", "--name-only"]).stdout.trim(),
    ).toBe("");

    deliverConfined("resumed turn done", { ending: { ending: "integrate" } });
    const resumed = await runAgentTurn(runtime, {
      target: resolveTurn(runtime, "implementer", "implementer"),
      cwd: taskWt,
      session: first.record.session,
      meta: { iteration: 1, slug: "a", step: "implement", round: 2 },
      vars: {
        ...implementerVars,
        task_path: path.join(runtime.paths.goalDir, "tasks", "a.md"),
        worktree: taskWt,
      },
      expectation: "any",
      repairTurns: 0,
    });
    expect(folderOf(fake.calls[1]!.prompt)).toBe(firstFolder);
    expect(resumed.outcome?.summary).toBe("resumed turn done");
    expect(
      repo.git(["-C", taskWt, "status", "--porcelain"]).stdout.trim(),
    ).toBe("");

    deliverConfined("architect turn done", {
      status: "done",
      decision: "done",
    });
    const arch = await runAgentTurn(runtime, {
      target: resolveTurn(runtime, "architect", "architect"),
      cwd: goalCheckout,
      meta: { iteration: 1, step: "architect", round: 1, architect: "main" },
      vars: {
        turn: "boundary",
        iteration: "1",
        intent_path: path.join(runtime.paths.goalDir, "intent.md"),
        plan_path: planPath,
        checkout: goalCheckout,
        pack_path: path.join(runtime.paths.goalDir, "pack.md"),
        digest_path: "",
        steers_index: "none",
      },
      expectation: "any",
      repairTurns: 0,
    });
    const archFolder = folderOf(fake.calls[2]!.prompt);
    expect(isInsideDir(goalCheckout, archFolder)).toBe(true);
    expect(arch.outcome?.summary).toBe("architect turn done");
    expect(snapshotPlan(planPath)).toBe(planBefore);
    expect(
      repo.git(["-C", goalCheckout, "status", "--porcelain"]).stdout.trim(),
    ).toBe("");
    repo.git(["-C", goalCheckout, "add", "-A"]);
    expect(
      repo
        .git(["-C", goalCheckout, "diff", "--cached", "--name-only"])
        .stdout.trim(),
    ).toBe("");
    repo.git(["-C", goalCheckout, "clean", "-fd"]);
    expect(fs.existsSync(archFolder)).toBe(true);

    const recordTexts = Object.values(folderFiles(runtime.paths.recordsRoot));
    for (const summary of [
      "task turn done",
      "resumed turn done",
      "architect turn done",
    ]) {
      expect(recordTexts.some((text) => text.includes(summary))).toBe(true);
    }
  });

  it("places a multi-repo launch folder inside the combined parent directory without touching child repos", async () => {
    const combined = makeTmp("factory-multirepo-parent-");
    const repoA = createTmpRepo();
    const repoB = createTmpRepo();
    const wtA = path.join(combined, "repo-a");
    const wtB = path.join(combined, "repo-b");
    repoA.createWorktree("factory-task/goal/multi", wtA);
    repoB.createWorktree("factory-task/goal/multi", wtB);

    const fake = new FakeHarness({ id: "fake" });
    const runtime = runtimeFor(fake, repoA.dir);
    await runtime.store.ensureLayout();
    fake.script((req) => {
      const folder = folderOf(req.prompt);
      const outcomeFile = outcomePathIn(req.prompt);
      expect(isInsideDir(combined, folder)).toBe(true);
      expect(isInsideDir(combined, outcomeFile)).toBe(true);
      fs.mkdirSync(path.dirname(outcomeFile), { recursive: true });
      fs.writeFileSync(
        outcomeFile,
        JSON.stringify({
          ending: { ending: "integrate" },
          summary: "multirepo ok",
          concerns: [],
          forward: [],
        }),
      );
      return fakeTurnResult(req);
    });
    const result = await runAgentTurn(runtime, {
      target: resolveTurn(runtime, "implementer", "implementer"),
      cwd: combined,
      meta: { iteration: 1, slug: "multi", step: "implement", round: 1 },
      vars: {
        ...implementerVars,
        task_path: path.join(runtime.paths.goalDir, "tasks", "multi.md"),
        worktree: combined,
      },
      expectation: "any",
      repairTurns: 0,
    });
    expect(result.outcome?.summary).toBe("multirepo ok");
    expect(fs.existsSync(path.join(wtA, ".folders"))).toBe(false);
    expect(fs.existsSync(path.join(wtB, ".folders"))).toBe(false);
    expect(repoA.git(["-C", wtA, "status", "--porcelain"]).stdout.trim()).toBe(
      "",
    );
    expect(repoB.git(["-C", wtB, "status", "--porcelain"]).stdout.trim()).toBe(
      "",
    );
  });

  it("fails loudly when .folders is tracked or negated by .gitignore", async () => {
    const trackedRepo = createTmpRepo();
    trackedRepo.writeFile(".folders/tracked.txt", "tracked\n");
    trackedRepo.commit("track .folders");
    await expect(ensureLaunchFoldersExcluded(trackedRepo.dir)).rejects.toThrow(
      /tracked in git/,
    );

    const negatedRepo = createTmpRepo();
    negatedRepo.writeFile(".gitignore", "!.folders\n");
    negatedRepo.commit("negate .folders");
    await expect(ensureLaunchFoldersExcluded(negatedRepo.dir)).rejects.toThrow(
      /not ignored by git/,
    );
  });
});
