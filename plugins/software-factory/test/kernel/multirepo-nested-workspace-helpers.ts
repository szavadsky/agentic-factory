import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { initGoal } from "../../src/cli/commands.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import { recoverLaunch } from "../../src/kernel/recovery.js";
import { taskTreeSeam } from "../../src/kernel/worktree/backend.js";
import {
  containmentSnapshot,
  containmentViolation,
  ensureTaskWorktree,
  mergeScratchRoot,
  taskWorktreesRoot,
} from "../../src/kernel/worktree.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { DEFAULT_RUN_YAML } from "./e2e-helpers.js";
import { task } from "./helpers.js";
import {
  type BackendFixture,
  GOAL,
  LAYOUTS,
  withPreparedRuntime,
} from "./multirepo-backend-real-e2e-helpers.js";
import {
  commitWorktree,
  countCwd,
  gateLines,
  makeProbe,
  taskStateOf,
} from "./multirepo-landing-helpers.js";
import { outcome } from "./test-env.js";

/**
 * A workspace launch whose primary repo is nested (`a/b/app`) beside a
 * top-level sibling (`lib`); the gate addresses the nested repo by its
 * workspace-relative path.
 */
export function buildNestedWorkspaceFixture(): BackendFixture {
  const root = makeTmp("factory-real-e2e-nested-");
  const wsDir = path.join(root, "ws");
  const probe = makeProbe("factory-real-e2e-probe-nested-");
  const app = createTmpRepo({ dir: path.join(wsDir, "a/b/app") });
  const lib = createTmpRepo({ dir: path.join(wsDir, "lib") });
  const factoryDir = path.join(wsDir, ".factory");
  fs.mkdirSync(factoryDir, { recursive: true });
  fs.writeFileSync(
    path.join(factoryDir, "repos.xml"),
    `<?xml version="1.0" encoding="UTF-8"?>\n<manifest>\n  <default revision="main" />\n  <project name="app" path="a/b/app" primary="true" />\n  <project name="lib" path="lib" />\n</manifest>\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(factoryDir, "repo.yaml"),
    yaml.stringify({
      baseBranch: "main",
      artifactRoot: ".factory/artifacts",
      gitBackEnd: { name: "repo-xml", layout: ".factory/repos.xml" },
      setup: [],
      gates: [
        {
          id: "nested",
          command: `cd a/b/app && ${countCwd(probe)} && test -f alpha-0.txt`,
        },
      ],
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(factoryDir, "run.yaml"),
    `${DEFAULT_RUN_YAML}worktreeRoot: ${JSON.stringify(path.join(root, "wt"))}\nsessions:\n  dir: ${JSON.stringify(path.join(root, "sessions"))}\n  keepRuns: 1\n  retention: short\n`,
    "utf8",
  );
  return {
    spec: LAYOUTS[1]!,
    root,
    launchDir: wsDir,
    projects: [app, lib],
    app,
    probe,
    harness: new FakeHarness({ id: "fake" }),
  };
}

/** Drives a nested-primary workspace through tree, gate, containment and landing. */
export async function verifyNestedWorkspace(
  fixture: BackendFixture,
): Promise<void> {
  const intentPath = path.join(fixture.root, "INTENT.md");
  fs.writeFileSync(intentPath, "# Goal\n\nNested layout.\n", "utf8");
  await initGoal({
    repo: fixture.launchDir!,
    goal: GOAL,
    intent: intentPath,
  });
  const alphaFile = task("alpha");
  await withPreparedRuntime(fixture, async (runtime) => {
    await recoverLaunch(runtime);
    await runtime.store.writeTask(alphaFile);
    const ensured = await ensureTaskWorktree(runtime, alphaFile);
    expect(ensured.error).toBeUndefined();
    const combined = taskWorktreesRoot(runtime, "alpha");
    expect(ensured.repos.map((entry) => entry.path)).toEqual([
      path.join(combined, "a/b/app"),
      path.join(combined, "lib"),
    ]);
    expect(ensured.combinedPath).toBe(combined);

    const seam = taskTreeSeam(runtime)!;
    const listed = await seam.backend.listTaskTrees(seam.ctx);
    expect(listed.map((tree) => tree.slug)).toEqual(["alpha"]);
    expect(listed[0]!.repos.map((entry) => entry.path)).toEqual(
      ensured.repos.map((entry) => entry.path),
    );

    for (const [index, entry] of ensured.repos.entries()) {
      await commitWorktree(
        runtime.repos[index]!,
        fixture.projects[index]!,
        entry.path,
        `alpha-${index}.txt`,
        `alpha ${index}\n`,
        `alpha work ${index}`,
      );
    }
    await executeTaskAction(
      runtime,
      alphaFile,
      { kind: "checks", slug: "alpha" },
      1,
      await taskStateOf(runtime, "alpha"),
    );
    const checks = (await runtime.store.listRecords())
      .filter((r) => r.slug === "alpha" && r.step === "checks")
      .at(-1);
    expect(checks?.ok).toBe(true);
    expect(gateLines(fixture.probe)).toContain(path.join(combined, "a/b/app"));

    // An operator edit in the nested repo's main checkout is an incident
    // on the task, not on a slug taken from the nested directory name.
    const snapshot = await containmentSnapshot(runtime, ensured.path);
    // A normal write inside the task's own nested worktree is not a
    // containment breach; a write beside the worktrees still breaches.
    fs.writeFileSync(path.join(ensured.repos[0]!.path, "made.txt"), "made\n");
    expect(
      await containmentViolation(
        runtime,
        ensured.path,
        ensured.branch,
        snapshot,
      ),
    ).toBeUndefined();
    fs.writeFileSync(path.join(combined, "beside.txt"), "beside\n");
    const besideBreach = await containmentViolation(
      runtime,
      ensured.path,
      ensured.branch,
      snapshot,
    );
    expect(besideBreach).toContain("created beside.txt");
    expect(besideBreach).not.toContain("made.txt");
    fs.rmSync(path.join(combined, "beside.txt"));
    fs.rmSync(path.join(ensured.repos[0]!.path, "made.txt"));
    fs.writeFileSync(path.join(fixture.app.dir, "stray.txt"), "operator\n");
    await containmentViolation(runtime, ensured.path, ensured.branch, snapshot);
    const incidents = (await runtime.store.listRecords()).filter(
      (r) => r.step === "containment",
    );
    expect(incidents.map((r) => r.slug)).toEqual(["alpha"]);
    fs.rmSync(path.join(fixture.app.dir, "stray.txt"));

    fixture.harness.script((req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "alpha approved",
          verdict: "approve",
          changeSummary: "approve alpha change",
        }),
      );
      return fakeTurnResult(req);
    });
    const reviewState = await taskStateOf(runtime, "alpha");
    await executeTaskAction(
      runtime,
      alphaFile,
      {
        kind: "step",
        slug: "alpha",
        step: "review",
        round: reviewState.round,
      },
      1,
      reviewState,
    );
    await executeTaskAction(
      runtime,
      alphaFile,
      { kind: "merge", slug: "alpha" },
      1,
      await taskStateOf(runtime, "alpha"),
    );
    const landed = (await runtime.store.listRecords())
      .filter((r) => r.slug === "alpha" && r.step === "merge")
      .at(-1);
    expect(landed?.ok).toBe(true);
    expect(landed?.refMoves).toHaveLength(2);
    // The landing gate's scratch mirrors the layout too, and the kept
    // scratch is a registered worktree of the nested repo.
    const scratch = path.join(mergeScratchRoot(runtime, 0), "a/b/app");
    expect(fs.existsSync(path.join(scratch, "alpha-0.txt"))).toBe(true);
    expect(
      fixture.app.git(["worktree", "list", "--porcelain"]).stdout,
    ).toContain(fs.realpathSync(scratch));
  });
}
