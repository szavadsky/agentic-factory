import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { commitAll } from "../../src/core/git/commit.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { mergeTask } from "../../src/kernel/integrate/merge-task.js";
import type { KernelRuntime, TaskFile } from "../../src/kernel/types.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { task } from "./helpers.js";
import {
  commitOnBranch,
  commitWorktree,
  headOf,
  makeRepoSetRuntime,
  makeWorkspace,
  prepareApprovedTask,
  taskStateOf,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo, runTaskSteps } from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithMap } from "./turn-map-helpers.js";

const MARKERS = "<<<<<<< ours\ntask\n=======\ngoal\n>>>>>>> theirs\n";

const mergeInFlight = (repo: TmpRepo, worktree: string): boolean =>
  repo.git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], {
    cwd: worktree,
    allowFail: true,
  }).code === 0;

const containsHead = (repo: TmpRepo, worktree: string, head: string): boolean =>
  repo.git(["merge-base", "--is-ancestor", head, "HEAD"], {
    cwd: worktree,
    allowFail: true,
  }).code === 0;

/** A fake turn that records the prompt it saw, then writes `content` to `file` in `worktree`. */
function scriptWrite(
  harness: FakeHarness,
  seen: string[],
  worktree: string,
  file: string,
  content: string | null,
): void {
  harness.script((req, ctx) => {
    seen.push(promptWithMap(req));
    if (content !== null)
      fs.writeFileSync(path.join(worktree, file), content, "utf8");
    ctx.writeOutcome(
      outcome({ summary: "turn done", changeSummary: `update ${file}` }),
    );
    return fakeTurnResult(req);
  });
}

async function parkOf(runtime: KernelRuntime, slug: string) {
  return (await runtime.store.listRecords()).find(
    (record) => record.slug === slug && record.step === "park",
  );
}

/** A started task whose sibling worktree and goal both wrote clash.txt. */
async function siblingClash(slug: string, resolution: string | null) {
  const { projects, goal } = makeWorkspace(2, [
    { id: "green", command: "true" },
  ]);
  const [, sibling] = projects as [TmpRepo, TmpRepo];
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRepoSetRuntime(projects, goal, { fake: harness });
  const file = task(slug);
  await runtime.store.writeTask(file);
  const ensured = await ensureTaskWorktree(runtime, file);
  const siblingWt = ensured.repos[1]!.path;
  await commitWorktree(
    runtime.repos[1]!,
    sibling,
    siblingWt,
    "clash.txt",
    "task\n",
    "task clash",
  );
  const goalHead = commitOnBranch(
    sibling,
    runtime.paths.integrationBranch,
    "clash.txt",
    "goal\n",
    "goal clash",
  );
  const seen: string[] = [];
  scriptWrite(harness, seen, siblingWt, "clash.txt", resolution);
  return { projects, sibling, runtime, file, siblingWt, goalHead, seen };
}

describe("multi-repo sibling conflict resolution", () => {
  it("resolves a sibling sync conflict on the sibling's own worktree and continues the task", async () => {
    const run = await siblingClash("alpha", "task\ngoal\n");
    try {
      await runTaskSteps(run.runtime, run.file, ["implement"]);

      expect(run.seen).toHaveLength(1);
      expect(run.seen[0]).toContain("clash.txt");
      expect(containsHead(run.sibling, run.siblingWt, run.goalHead)).toBe(true);
      expect(mergeInFlight(run.sibling, run.siblingWt)).toBe(false);
      expect(await parkOf(run.runtime, "alpha")).toBeUndefined();
      const records = await run.runtime.store.listRecords();
      const advance = records.find((rec) => rec.step === "base-advance");
      expect(advance?.ok).toBe(true);
      expect(advance?.headTree).toBeDefined();
    } finally {
      for (const repo of run.projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("aborts the sibling merge and parks naming the sibling repo when the turn leaves markers", async () => {
    const run = await siblingClash("beta", null);
    try {
      await runTaskSteps(run.runtime, run.file, ["implement"]);
      // The unresolved file keeps the merge's own markers.
      expect(mergeInFlight(run.sibling, run.siblingWt)).toBe(false);
      expect(containsHead(run.sibling, run.siblingWt, run.goalHead)).toBe(
        false,
      );
      const parked = await parkOf(run.runtime, "beta");
      expect(parked?.cause?.kind).toBe("base-conflict");
      expect(parked?.cause?.detail).toBe(
        `${path.basename(run.sibling.dir)}/clash.txt`,
      );
    } finally {
      for (const repo of run.projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("parks when the turn writes markers into the sibling's conflicted file", async () => {
    const run = await siblingClash("gamma", MARKERS);
    try {
      await runTaskSteps(run.runtime, run.file, ["implement"]);
      expect(mergeInFlight(run.sibling, run.siblingWt)).toBe(false);
      const parked = await parkOf(run.runtime, "gamma");
      expect(parked?.cause?.kind).toBe("base-conflict");
      expect(parked?.cause?.detail).toContain(
        `${path.basename(run.sibling.dir)}/clash.txt`,
      );
    } finally {
      for (const repo of run.projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("sends a sibling landing conflict to a resolve turn on the sibling worktree", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const [, sibling] = projects as [TmpRepo, TmpRepo];
    const harness = new FakeHarness({ id: "fake" });
    try {
      const runtime = await makeRepoSetRuntime(projects, goal, {
        fake: harness,
      });
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        projects,
        "delta",
        true,
      );
      const siblingWt = ensured.repos[1]!.path;
      await commitWorktree(
        runtime.repos[1]!,
        sibling,
        siblingWt,
        "clash.txt",
        "task\n",
        "task clash",
      );
      const goalHead = commitOnBranch(
        sibling,
        runtime.paths.integrationBranch,
        "clash.txt",
        "goal\n",
        "goal clash",
      );
      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "delta"));
      const failed = (await runtime.store.listRecords()).find(
        (record) => record.slug === "delta" && record.step === "merge",
      );
      expect(failed?.cause?.kind).toBe("conflict");

      const seen: string[] = [];
      harness.script((req, ctx) => {
        seen.push(promptWithMap(req));
        expect(mergeInFlight(sibling, siblingWt)).toBe(true);
        fs.writeFileSync(path.join(siblingWt, "clash.txt"), "both\n", "utf8");
        ctx.writeOutcome(outcome({ summary: "resolved" }));
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, file, ["resolve"]);

      expect(seen).toHaveLength(1);
      const prompt = seen[0]!;
      const siblingRepo = path.basename(sibling.dir);
      expect(prompt).toContain("task-local");
      expect(prompt).toContain("pending merges:");
      expect(prompt).toContain(`repo \`${siblingRepo}\``);
      expect(prompt).toContain(siblingWt);
      expect(prompt).toContain(ensured.repos[1]!.branch);
      expect(prompt).toContain(goalHead);
      expect(prompt).toContain(`${siblingRepo}/clash.txt`);
      expect(containsHead(sibling, siblingWt, goalHead)).toBe(true);
      expect(mergeInFlight(sibling, siblingWt)).toBe(false);
      expect(
        sibling.git(["show", "HEAD:clash.txt"], { cwd: siblingWt }).stdout,
      ).toBe("both");
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("renders both repo worktrees when primary and sibling merges both conflict", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const [app, sibling] = projects as [TmpRepo, TmpRepo];
    const harness = new FakeHarness({ id: "fake" });
    try {
      const runtime = await makeRepoSetRuntime(projects, goal, {
        fake: harness,
      });
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        projects,
        "theta",
        true,
      );
      const primaryWt = ensured.repos[0]!.path;
      const siblingWt = ensured.repos[1]!.path;
      await commitWorktree(
        runtime.repos[0]!,
        app,
        primaryWt,
        "clash.txt",
        "primary task\n",
        "primary task clash",
      );
      await commitWorktree(
        runtime.repos[1]!,
        sibling,
        siblingWt,
        "clash.txt",
        "sibling task\n",
        "sibling task clash",
      );
      const branch = runtime.paths.integrationBranch;
      fs.writeFileSync(
        path.join(runtime.paths.goalCheckout, "clash.txt"),
        "primary goal\n",
        "utf8",
      );
      await commitAll(
        runtime.repo,
        runtime.paths.goalCheckout,
        "primary goal clash",
      );
      const primaryHead = headOf(app, branch);
      const siblingHead = commitOnBranch(
        sibling,
        branch,
        "clash.txt",
        "sibling goal\n",
        "sibling goal clash",
      );
      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "theta"));
      const failed = (await runtime.store.listRecords()).find(
        (record) => record.slug === "theta" && record.step === "merge",
      );
      expect(failed?.cause?.kind).toBe("conflict");

      const seen: string[] = [];
      harness.script((req, ctx) => {
        seen.push(promptWithMap(req));
        fs.writeFileSync(path.join(primaryWt, "clash.txt"), "both\n", "utf8");
        fs.writeFileSync(path.join(siblingWt, "clash.txt"), "both\n", "utf8");
        ctx.writeOutcome(outcome({ summary: "resolved both repos" }));
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, file, ["resolve"]);

      expect(seen).toHaveLength(1);
      const prompt = seen[0]!;
      const primaryRepo = path.basename(app.dir);
      const siblingRepo = path.basename(sibling.dir);
      expect(prompt).toContain("task-local");
      expect(prompt).toContain("pending merges:");
      expect(prompt).toContain(`repo \`${primaryRepo}\``);
      expect(prompt).toContain(primaryWt);
      expect(prompt).toContain(ensured.repos[0]!.branch);
      expect(prompt).toContain(primaryHead);
      expect(prompt).toContain(`${primaryRepo}/clash.txt`);
      expect(prompt).toContain(`repo \`${siblingRepo}\``);
      expect(prompt).toContain(siblingWt);
      expect(prompt).toContain(ensured.repos[1]!.branch);
      expect(prompt).toContain(siblingHead);
      expect(prompt).toContain(`${siblingRepo}/clash.txt`);
      expect(containsHead(app, primaryWt, primaryHead)).toBe(true);
      expect(containsHead(sibling, siblingWt, siblingHead)).toBe(true);
      expect(mergeInFlight(app, primaryWt)).toBe(false);
      expect(mergeInFlight(sibling, siblingWt)).toBe(false);
      expect(await parkOf(runtime, "theta")).toBeUndefined();
      expect(
        app.git(["show", "HEAD:clash.txt"], { cwd: primaryWt }).stdout,
      ).toBe("both");
      expect(
        sibling.git(["show", "HEAD:clash.txt"], { cwd: siblingWt }).stdout,
      ).toBe("both");
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 240_000);

  it("resolves a primary-only conflict in a two-repo project as before", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const [app, sibling] = projects as [TmpRepo, TmpRepo];
    const harness = new FakeHarness({ id: "fake" });
    try {
      const runtime = await makeRepoSetRuntime(projects, goal, {
        fake: harness,
      });
      const file: TaskFile = task("epsilon");
      await runtime.store.writeTask(file);
      const ensured = await ensureTaskWorktree(runtime, file);
      await commitWorktree(
        runtime.repo,
        app,
        ensured.path,
        "clash.txt",
        "task\n",
        "task clash",
      );
      fs.writeFileSync(
        path.join(runtime.paths.goalCheckout, "clash.txt"),
        "goal\n",
      );
      await commitAll(runtime.repo, runtime.paths.goalCheckout, "goal clash");
      const goalHead = app
        .git(["rev-parse", runtime.paths.integrationBranch])
        .stdout.trim();
      const seen: string[] = [];
      scriptWrite(harness, seen, ensured.path, "clash.txt", "task\ngoal\n");

      await runTaskSteps(runtime, file, ["implement"]);

      expect(containsHead(app, ensured.path, goalHead)).toBe(true);
      expect(mergeInFlight(app, ensured.path)).toBe(false);
      expect(mergeInFlight(sibling, ensured.repos[1]!.path)).toBe(false);
      expect(await parkOf(runtime, "epsilon")).toBeUndefined();
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);
});
