import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { statusGoal } from "../../src/cli/commands/goal.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import { syncTaskBranch } from "../../src/kernel/flow-sync.js";
import { goalChangeNote } from "../../src/kernel/goal-change-note.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { syncSiblingRepos } from "../../src/kernel/steward/sibling-sync.js";
import type { KernelRuntime, TaskFile } from "../../src/kernel/types.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { lostGoalChanges } from "../../src/kernel/worktree/lost-goal-changes.js";
import { resolvedMerge } from "../helpers/resolved-merge.js";
import { syncAndListLost } from "../helpers/sync-runtime.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { commitIn } from "./base-sync-helpers.js";
import { deriveState, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  commitOnBranch,
  makeRepoSetRuntime,
  makeWorkspace,
} from "./multirepo-landing-helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

let repo: TmpRepo;

beforeEach(() => {
  repo = createTmpRepo();
});

afterEach(() => {
  repo.cleanup();
});

const sync = (wt: string) => syncAndListLost(repo.dir, wt);

/** Writes (`null` deletes) worktree files and commits them on the task branch. */
function commitTask(wt: string, files: Record<string, string | null>): void {
  for (const [name, content] of Object.entries(files)) {
    if (content === null) fs.rmSync(path.join(wt, name));
    else fs.writeFileSync(path.join(wt, name), content);
  }
  repo.git(["add", "-A"], { cwd: wt });
  repo.git(["commit", "-m", "later task change"], { cwd: wt });
}

describe("lostGoalChanges on a task change made after the sync merge", () => {
  it.each([
    ["deletes the file", null],
    ["reverts the file to the base version", "base\n"],
    ["reverts the file to the pre-merge task version", "task\n"],
  ])(
    "reports nothing on every later sync when the task %s",
    async (_name, content) => {
      const { wt } = resolvedMerge(repo, "goal\n");
      commitTask(wt, { "f.txt": content });
      expect((await sync(wt)).lost).toEqual([]);
      repo.writeFile("h.txt", "h\n");
      repo.commit("unrelated goal change");
      repo.git(["merge", "main"], { cwd: wt });
      expect((await sync(wt)).lost).toEqual([]);
    },
    300_000,
  );

  it("reports nothing when the task deletes a goal-added file the merge brought in", async () => {
    repo.writeFile("f.txt", "base\n");
    repo.commit("base");
    repo.createBranch("task");
    const wt = repo.createWorktree("task");
    commitTask(wt, { "task.txt": "task\n" });
    repo.writeFile("new.txt", "new\n");
    repo.commit("goal adds new");
    repo.git(["merge", "main"], { cwd: wt });
    commitTask(wt, { "new.txt": null });
    expect((await sync(wt)).lost).toEqual([]);
  }, 300_000);

  it("reports nothing when the task moves a file the merge kept the goal edit of", async () => {
    const { wt } = resolvedMerge(repo, "goal\n");
    repo.git(["mv", "f.txt", "moved.txt"], { cwd: wt });
    repo.git(["commit", "-m", "later task change"], { cwd: wt });
    expect((await sync(wt)).lost).toEqual([]);
    repo.writeFile("h.txt", "h\n");
    repo.commit("unrelated goal change");
    repo.git(["merge", "main"], { cwd: wt });
    expect((await sync(wt)).lost).toEqual([]);
  }, 300_000);

  it("still reports a lost goal edit once the task deletes the file", async () => {
    const { wt } = resolvedMerge(repo, "task\n");
    commitTask(wt, { "f.txt": null });
    expect(await sync(wt)).toMatchObject({ lost: ["f.txt"] });
  }, 300_000);

  it("reports only the edit the merge lost beside a deliberate delete", async () => {
    repo.writeFile("f.txt", "base\n");
    repo.writeFile("g.txt", "base\n");
    repo.commit("base");
    repo.createBranch("task");
    const wt = repo.createWorktree("task");
    commitTask(wt, { "g.txt": "task\n" });
    repo.writeFile("f.txt", "goal\n");
    repo.writeFile("g.txt", "goal\n");
    repo.commit("goal change");
    // The resolution keeps the goal's f.txt and loses its g.txt.
    expect(
      repo.git(["merge", "main"], { cwd: wt, allowFail: true }).code,
    ).not.toBe(0);
    commitTask(wt, { "g.txt": "task\n" });
    commitTask(wt, { "f.txt": null });
    expect(await sync(wt)).toMatchObject({ lost: ["g.txt"] });
  }, 300_000);
});

describe("lostGoalChanges naming the goal commit", () => {
  it("names the commit that changed the path, not the merged goal head", async () => {
    repo.writeFile("f.txt", "base\n");
    repo.commit("base");
    repo.createBranch("task");
    const wt = repo.createWorktree("task");
    commitTask(wt, { "f.txt": "task\n" });
    repo.writeFile("f.txt", "goal\n");
    const goalChange = repo.commit("goal change");
    repo.writeFile("h.txt", "h\n");
    const goalHead = repo.commit("unrelated goal change");
    expect(
      repo.git(["merge", "main"], { cwd: wt, allowFail: true }).code,
    ).not.toBe(0);
    commitTask(wt, { "f.txt": "task\n" });
    const head = repo.git(["rev-parse", "HEAD"], { cwd: wt }).stdout.trim();
    expect(await lostGoalChanges(wt, goalHead, head)).toEqual([
      { path: "f.txt", commit: goalChange },
    ]);
  }, 300_000);
});

/** A flow task whose sync resolution kept its own `beta.txt` over the goal's. */
async function taskThatLostAGoalChange() {
  const flow = setupFlowRepo({
    identity: { name: "Kernel Test", email: "kernel@test" },
  });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(flow.repo, flow.goal, { fake: harness });
  const beta = task("beta");
  await writeTask(runtime, beta);
  const prompts: string[] = [];
  const turn = (
    files: Record<string, string>,
    patch: Record<string, unknown>,
  ) =>
    harness.script((req, ctx) => {
      prompts.push(promptWithFolder(req));
      for (const [name, content] of Object.entries(files))
        fs.writeFileSync(path.join(req.cwd!, name), content);
      ctx.writeOutcome(
        outcome({ summary: "done", changeSummary: "change beta", ...patch }),
      );
      return fakeTurnResult(req);
    });
  turn({ "beta.txt": "task\n" }, {});
  await runFlowStep(runtime, beta, "implement");
  const goalCommit = commitIn(
    flow.repo,
    goalCheckout(flow.repo, flow.goal),
    "beta.txt",
    "goal\n",
    "goal owns beta",
  );
  const wt = path.join(
    runtime.paths.worktreeRoot,
    `${flow.goal}-tasks`,
    beta.slug,
  );
  flow.repo.git(["merge", goalCommit], { cwd: wt, allowFail: true });
  fs.writeFileSync(path.join(wt, "beta.txt"), "task\n");
  flow.repo.git(["add", "beta.txt"], { cwd: wt });
  flow.repo.git(["commit", "-m", "resolve keeping task"], { cwd: wt });
  prompts.length = 0;
  const line = `\`beta.txt\` no longer carries goal commit ${goalCommit.slice(0, 10)}`;
  return { ...flow, runtime, beta, wt, turn, prompts, line, goalCommit };
}

async function runFlowStep(
  runtime: KernelRuntime,
  file: TaskFile,
  step: string,
): Promise<void> {
  const state = (await deriveState(runtime)).tasks[file.slug]!;
  await executeTaskAction(
    runtime,
    file,
    { kind: "step", slug: file.slug, step, round: state.round },
    1,
    state,
  );
}

const mentions = (prompt: string, line: string) =>
  prompt.split(line).length - 1;

describe("a goal change the task tree no longer carries", () => {
  it("is one line for the next reviewer and author, and gone once the author keeps it", async () => {
    const {
      repo: flow,
      runtime,
      beta,
      turn,
      prompts,
      line,
    } = await taskThatLostAGoalChange();
    try {
      turn({}, { verdict: "changes", findings: ["add a second file"] });
      await runFlowStep(runtime, beta, "review");
      turn({ "second.txt": "second\n" }, {});
      await runFlowStep(runtime, beta, "implement");
      turn({}, { verdict: "approve" });
      await runFlowStep(runtime, beta, "review");

      expect(prompts.map((prompt) => mentions(prompt, line))).toEqual([
        1, 1, 0,
      ]);
      const records = await runtime.store.listRecords();
      expect(
        records.filter(
          (record) => record.step === "sync" || record.step === "park",
        ),
      ).toEqual([]);
    } finally {
      cleanupFlowRepo(flow);
    }
  }, 120_000);

  it("is gone once an approving reviewer keeps it", async () => {
    const {
      repo: flow,
      runtime,
      beta,
      wt,
      turn,
      prompts,
      line,
    } = await taskThatLostAGoalChange();
    try {
      turn({}, { verdict: "approve" });
      await runFlowStep(runtime, beta, "review");

      expect(mentions(prompts[0]!, line)).toBe(1);
      const records = await runtime.store.listRecords();
      expect(await goalChangeNote(runtime, records, "beta", wt)).toEqual({
        changes: [],
        lines: [],
      });
    } finally {
      cleanupFlowRepo(flow);
    }
  }, 120_000);

  it("is gone once the author restores it", async () => {
    const {
      repo: flow,
      runtime,
      beta,
      wt,
      turn,
      prompts,
      line,
    } = await taskThatLostAGoalChange();
    try {
      // A failed turn settles nothing: only the restored tree clears the line.
      turn({ "beta.txt": "goal\n" }, { status: "failed" });
      await runFlowStep(runtime, beta, "implement");

      expect(mentions(prompts[0]!, line)).toBe(1);
      expect(await goalChangeNote(runtime, [], "beta", wt)).toEqual({
        changes: [],
        lines: [],
      });
    } finally {
      cleanupFlowRepo(flow);
    }
  }, 120_000);

  it("passes with a note when the git evidence is unreadable", async () => {
    const { repo: flow, runtime, beta, wt } = await taskThatLostAGoalChange();
    try {
      const tree = flow
        .git(["rev-parse", "HEAD^{tree}"], { cwd: wt })
        .stdout.trim();
      const object = path.join(
        flow.dir,
        ".git",
        "objects",
        tree.slice(0, 2),
        tree.slice(2),
      );
      fs.chmodSync(object, 0o644);
      fs.writeFileSync(object, "corrupt-not-a-git-object\n");

      const synced = await syncTaskBranch(
        runtime,
        { iteration: 1, slug: beta.slug, round: 1, revision: 0 },
        { path: wt },
      );
      expect(synced.kind).toBe("ready");
      const note = await goalChangeNote(runtime, [], beta.slug, wt);
      expect(note.changes).toEqual([]);
      expect(note.lines).toHaveLength(1);
      expect(note.lines[0]).toContain("unreadable");
      expect(note.lines[0]).not.toContain("\n");
    } finally {
      cleanupFlowRepo(flow);
    }
  }, 120_000);

  it("still loads a goal whose records hold a retired sync-drop acceptance", async () => {
    const { repo: flow, goal, runtime, beta } = await taskThatLostAGoalChange();
    try {
      await runtime.store.appendRecord(
        scriptMeta(1, "sync-drop-accepted", { slug: beta.slug }),
        {
          ok: true,
          acceptedSyncDrop: {
            merge: "0".repeat(40),
            paths: ["beta.txt"],
            reason: "kept",
          },
        } as { ok: boolean },
      );

      expect((await deriveState(runtime)).tasks.beta?.park).toBeUndefined();
      const status = await statusGoal(flow.dir, goal, { json: true });
      expect(status.statusJson).not.toContain("acceptedSyncDrops");
    } finally {
      cleanupFlowRepo(flow);
    }
  }, 120_000);

  it("neither blocks a sibling merge nor loses the sibling's name in the line", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const sibling = projects[1]!;
    try {
      const runtime = await makeRepoSetRuntime(projects, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const file = task("alpha");
      await runtime.store.writeTask(file);
      commitOnBranch(
        sibling,
        runtime.paths.integrationBranch,
        "clash.txt",
        "base\n",
        "base clash",
      );
      const ensured = await ensureTaskWorktree(runtime, file);
      const primaryWt = ensured.repos[0]!.path;
      const siblingWt = ensured.repos[1]!.path;
      sibling.git(["rm", "clash.txt"], { cwd: siblingWt });
      sibling.git(["commit", "-m", "delete clash"], { cwd: siblingWt });
      const goalHead = commitOnBranch(
        sibling,
        runtime.paths.integrationBranch,
        "clash.txt",
        "goal\n",
        "goal clash",
      );
      sibling.git(["merge", goalHead], { cwd: siblingWt, allowFail: true });
      sibling.git(["rm", "clash.txt"], { cwd: siblingWt });
      sibling.git(["commit", "-m", "resolve keeping deletion"], {
        cwd: siblingWt,
      });

      expect(
        await syncSiblingRepos(runtime, "alpha", primaryWt),
      ).toBeUndefined();
      const note = await goalChangeNote(runtime, [], "alpha", primaryWt);
      expect(note.changes).toEqual([
        `${goalHead} ${path.basename(sibling.dir)}/clash.txt`,
      ]);
    } finally {
      for (const p of projects) cleanupFlowRepo(p);
    }
  }, 180_000);
});
