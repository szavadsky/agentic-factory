import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync } from "../../src/core/fs-retry.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { commitTaskRepos } from "../../src/kernel/flow-commit.js";
import {
  goalChangeNote,
  lostGoalChangesAtHead,
} from "../../src/kernel/goal-change-note.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { commitIn } from "./base-sync-helpers.js";
import { task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  commitOnBranch,
  commitWorktree,
  makeRepoSetRuntime,
  makeWorkspace,
} from "./multirepo-landing-helpers.js";
import {
  goalCheckout,
  makeRuntime,
  runTaskSteps,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const NOTHING = { changes: [], lines: [] };

const mentions = (prompt: string, line: string) =>
  prompt.split(line).length - 1;

/** A flow task whose turns write the scripted files and outcome fields. */
async function flowTask() {
  const flow = setupFlowRepo({
    identity: { name: "Kernel Test", email: "kernel@test" },
  });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(flow.repo, flow.goal, { fake: harness });
  const beta = task("beta");
  await writeTask(runtime, beta);
  const prompts: string[] = [];
  const script = (
    files: Record<string, string>,
    patch: Record<string, unknown> = {},
  ) =>
    harness.script((req, ctx) => {
      prompts.push(promptWithFolder(req));
      for (const [name, content] of Object.entries(files))
        fs.writeFileSync(path.join(req.cwd!, name), content);
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "done",
          changeSummary: "change beta",
          ...patch,
        }),
      );
      return fakeTurnResult(req);
    });
  const wt = (await ensureTaskWorktree(runtime, beta)).path;
  const goal = (file: string, content: string) =>
    commitIn(
      flow.repo,
      goalCheckout(flow.repo, flow.goal),
      file,
      content,
      `goal writes ${file}`,
    );
  const note = async () =>
    goalChangeNote(runtime, await runtime.store.listRecords(), beta.slug, wt);
  return { flow, harness, runtime, beta, wt, prompts, script, goal, note };
}

const lostLine = (file: string, commit: string) =>
  `\`${file}\` no longer carries goal commit ${commit.slice(0, 10)}`;

/** A task whose sync conflict resolution kept its own beta.txt over the goal's. */
async function syncLostGoalChange() {
  const t = await flowTask();
  t.script({ "beta.txt": "task\n" });
  await runTaskSteps(t.runtime, t.beta, ["implement"]);
  const goalCommit = t.goal("beta.txt", "goal\n");
  t.script({ "beta.txt": "task\n" });
  await runTaskSteps(t.runtime, t.beta, ["implement"]);
  return { ...t, goalCommit, line: lostLine("beta.txt", goalCommit) };
}

describe("goal change note after a merge that lost a goal change", () => {
  it("names the change on the next reviewer and author turns until a delivery settles it", async () => {
    const t = await syncLostGoalChange();
    t.prompts.length = 0;
    t.script({}, { verdict: "changes", findings: ["add a second file"] });
    await runTaskSteps(t.runtime, t.beta, ["review"]);
    expect(mentions(t.prompts[0]!, t.line)).toBe(1);
    t.prompts.length = 0;
    t.script({ "second.txt": "second\n" });
    await runTaskSteps(t.runtime, t.beta, ["implement"]);
    expect(mentions(t.prompts[0]!, t.line)).toBe(1);
    t.prompts.length = 0;
    t.script({}, { verdict: "approve" });
    await runTaskSteps(t.runtime, t.beta, ["review"]);
    expect(mentions(t.prompts[0]!, t.line)).toBe(0);
    const records = await t.runtime.store.listRecords();
    expect(
      records.filter(
        (record) => record.step === "sync" || record.step === "park",
      ),
    ).toEqual([]);
    expect(await t.note()).toEqual(NOTHING);
  });

  it("records a resolve step's merge loss for the next turn", async () => {
    const t = await flowTask();
    t.script({ "beta.txt": "task\n" });
    await runTaskSteps(t.runtime, t.beta, ["implement"]);
    const goalCommit = t.goal("beta.txt", "goal\n");
    t.prompts.length = 0;
    // A resolve step takes the shared base only: a status, no ending.
    t.script(
      { "beta.txt": "task\n" },
      { ending: undefined, changeSummary: undefined },
    );
    await runTaskSteps(t.runtime, t.beta, ["resolve"]);
    expect(t.prompts).toHaveLength(1);
    t.prompts.length = 0;
    t.script({}, { verdict: "approve" });
    await runTaskSteps(t.runtime, t.beta, ["review"]);
    expect(mentions(t.prompts[0]!, lostLine("beta.txt", goalCommit))).toBe(1);
  });

  // `task` is committed on the task tree after the loss, `goal` on the goal head.
  for (const row of [
    { name: "the task restores it", task: "goal\n", listed: false },
    { name: "the goal head adopts the task's", goal: "task\n", listed: false },
    { name: "the task blends both", task: "blend\n", listed: false },
    { name: "the goal head advances", goal: "goal2\n", listed: true },
    {
      name: "the goal head advances and the task restores the merged version",
      goal: "goal2\n",
      task: "goal\n",
      listed: false,
    },
  ]) {
    it(`judges the loss on the current trees when ${row.name}`, async () => {
      const t = await syncLostGoalChange();
      if (row.goal !== undefined) t.goal("beta.txt", row.goal);
      if (row.task !== undefined)
        commitIn(t.flow.repo, t.wt, "beta.txt", row.task, "task edit");
      const note = await t.note();
      if (row.listed)
        expect(note.changes).toEqual([`${t.goalCommit} beta.txt`]);
      else expect(note).toEqual(NOTHING);
    });
  }

  it("carries at most twenty changes, the rest once those are settled", async () => {
    const t = await flowTask();
    const files = Array.from({ length: 21 }, (_, i) => `n${i + 10}.txt`);
    const checkout = goalCheckout(t.flow.repo, t.flow.goal);
    for (const file of files)
      fs.writeFileSync(path.join(checkout, file), "goal\n");
    t.goal("last.txt", "goal\n");
    const merged = {
      seq: 1,
      slug: "beta",
      lostGoalChanges: files.map((goalPath) => ({
        kind: "added",
        goalPath,
        goalEntry: "goal",
        commit: "a".repeat(40),
        prefix: "",
      })),
    } as unknown as StepRecord;
    const first = await goalChangeNote(t.runtime, [merged], "beta", t.wt);
    expect(first.lines).toHaveLength(20);
    const settled = {
      seq: 2,
      slug: "beta",
      goalChanges: first.changes,
      outcome: { ending: { ending: "integrate" } },
    } as unknown as StepRecord;
    const rest = await goalChangeNote(
      t.runtime,
      [merged, settled],
      "beta",
      t.wt,
    );
    expect(rest.changes).toEqual([`${"a".repeat(40)} n30.txt`]);
  });
});

/** File contents to write; `null` deletes the file. */
type Files = Record<string, string | null>;

const BASE = "one\ntwo\nthree\n";

function commitFiles(repo: TmpRepo, files: Files, message: string): void {
  for (const [name, text] of Object.entries(files)) {
    if (text === null) removeFileSync(path.join(repo.dir, name));
    else repo.writeFile(name, text);
  }
  repo.git(["add", "-A"]);
  repo.git(["commit", "--allow-empty", "-m", message]);
}

describe("merge loss capture", () => {
  const rows: {
    name: string;
    goal: Files;
    task?: Files;
    resolve?: Files;
    lost: [string, string][];
  }[] = [
    {
      name: "a goal edit resolved to the task's version",
      goal: { "f.txt": "goal\n" },
      task: { "f.txt": "task\n" },
      resolve: { "f.txt": "task\n" },
      lost: [["base", "f.txt"]],
    },
    {
      name: "a goal edit resolved to a blend",
      goal: { "f.txt": "goal\n" },
      task: { "f.txt": "task\n" },
      resolve: { "f.txt": "blend\n" },
      lost: [],
    },
    { name: "a clean merge", goal: { "f.txt": "goal\n" }, lost: [] },
    {
      name: "a goal edit resolved into a deletion",
      goal: { "f.txt": "goal\n" },
      task: { "f.txt": "task\n" },
      resolve: { "f.txt": null },
      lost: [["base", "f.txt"]],
    },
    {
      name: "a rename-only goal change that lost the file",
      goal: { "f.txt": null, "g.txt": BASE },
      task: { "f.txt": "one\ntwo\ntask\n" },
      resolve: { "g.txt": null },
      lost: [["base", "g.txt"]],
    },
    {
      name: "a rename-only goal change carrying the task's edit",
      goal: { "f.txt": null, "g.txt": BASE },
      task: { "f.txt": "one\ntwo\ntask\n" },
      lost: [],
    },
    {
      name: "a goal-added file resolved to the task's version",
      goal: { "n.txt": "goal\n" },
      task: { "n.txt": "task\n" },
      resolve: { "n.txt": "task\n" },
      lost: [["added", "n.txt"]],
    },
    {
      name: "a goal-added file the resolution removed",
      goal: { "n.txt": "goal\n" },
      resolve: { "n.txt": null },
      lost: [["added", "n.txt"]],
    },
  ];
  for (const row of rows) {
    it(`judges ${row.name}`, async () => {
      const repo = createTmpRepo();
      commitFiles(repo, { "f.txt": BASE }, "base");
      repo.git(["checkout", "-b", "goal"]);
      commitFiles(repo, row.goal, "goal");
      repo.git(["checkout", "-b", "task", "HEAD~1"]);
      commitFiles(repo, { "t.txt": "task\n", ...row.task }, "task");
      repo.git(["merge", "--no-ff", "--no-commit", "goal"], {
        allowFail: true,
      });
      commitFiles(repo, row.resolve ?? {}, "resolve");
      const { changes } = await lostGoalChangesAtHead(repo.dir, "");
      expect(changes.map((c) => [c.kind, c.goalPath])).toEqual(row.lost);
    });
  }
});

/** Makes the Git object `id` of `repo` unreadable; returns its restore. */
function corruptObject(repoDir: string, id: string): () => void {
  const object = path.join(
    repoDir,
    ".git",
    "objects",
    id.slice(0, 2),
    id.slice(2),
  );
  const bytes = fs.readFileSync(object);
  const mode = fs.statSync(object).mode & 0o777;
  fs.chmodSync(object, 0o644);
  fs.writeFileSync(object, "corrupt-not-a-git-object\n");
  return () => {
    fs.writeFileSync(object, bytes);
    fs.chmodSync(object, mode);
  };
}

describe("goal change note with unreadable git evidence", () => {
  it("passes with a note when the current tree is unreadable", async () => {
    const t = await syncLostGoalChange();
    const tree = t.flow.repo
      .git(["rev-parse", "HEAD^{tree}"], { cwd: t.wt })
      .stdout.trim();
    corruptObject(t.flow.repo.dir, tree);
    const note = await t.note();
    expect(note.changes).toEqual([]);
    expect(note.lines).toHaveLength(1);
    expect(note.lines[0]).toContain("unreadable");
    expect(note.lines[0]).not.toContain("\n");
  });

  it("retries merge evidence that was unreadable at capture", async () => {
    const t = await flowTask();
    t.script({ "beta.txt": "task\n" });
    await runTaskSteps(t.runtime, t.beta, ["implement"]);
    const taskHead = t.flow.repo
      .git(["rev-parse", "HEAD"], { cwd: t.wt })
      .stdout.trim();
    const goalCommit = t.goal("beta.txt", "goal\n");
    const base = t.flow.repo
      .git(["merge-base", taskHead, goalCommit], { cwd: t.wt })
      .stdout.trim();
    const baseTree = t.flow.repo
      .git(["rev-parse", `${base}^{tree}`], { cwd: t.wt })
      .stdout.trim();
    let restore = () => {};
    t.harness.script((req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "task\n");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "done",
          changeSummary: "beta",
        }),
      );
      restore = corruptObject(t.flow.repo.dir, baseTree);
      return fakeTurnResult(req);
    });
    await runTaskSteps(t.runtime, t.beta, ["implement"]);
    const records = await t.runtime.store.listRecords();
    expect(
      records.some(
        (record) => (record.goalChangeEvidenceErrors?.length ?? 0) > 0,
      ),
    ).toBe(true);
    const unreadable = await t.note();
    expect(unreadable.changes).toEqual([]);
    expect(unreadable.lines).toHaveLength(1);
    expect(unreadable.lines[0]).toContain("unreadable");
    restore();
    const retried = await t.note();
    expect(retried.changes).toEqual([`${goalCommit} beta.txt`]);
    expect(retried.lines).toHaveLength(1);
  });
});

describe("goal change note across a repo set", () => {
  async function repoSetTask() {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRepoSetRuntime(projects, goal, { fake: harness });
    const alpha = task("alpha");
    await writeTask(runtime, alpha);
    const ensured = await ensureTaskWorktree(runtime, alpha);
    return { projects, harness, runtime, alpha, ensured };
  }

  it("prefixes a sibling repo's lost path in the line", async () => {
    const { projects, harness, runtime, alpha, ensured } = await repoSetTask();
    const sibling = projects[1]!;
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
    harness.script((req, ctx) => {
      fs.writeFileSync(path.join(siblingWt, "clash.txt"), "task\n");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "resolved",
          changeSummary: "keep task clash",
        }),
      );
      return fakeTurnResult(req);
    });
    await runTaskSteps(runtime, alpha, ["implement"]);
    const note = await goalChangeNote(
      runtime,
      await runtime.store.listRecords(),
      alpha.slug,
      ensured.repos[0]!.path,
    );
    const lost = `${path.basename(sibling.dir)}/clash.txt`;
    expect(note.changes).toEqual([`${goalHead} ${lost}`]);
    expect(note.lines[0]).toContain(lost);
  });

  it("records the unreadable evidence of every repo", async () => {
    const { projects, runtime, alpha, ensured } = await repoSetTask();
    for (const [i, repo] of projects.entries()) {
      const wt = ensured.repos[i]!.path;
      await commitWorktree(
        runtime.repos[i]!,
        repo,
        wt,
        "own.txt",
        "task\n",
        "task",
      );
      commitOnBranch(
        repo,
        runtime.paths.integrationBranch,
        "theirs.txt",
        "goal\n",
        "goal",
      );
      repo.git(["merge", "--no-edit", runtime.paths.integrationBranch], {
        cwd: wt,
      });
      const base = repo
        .git(["merge-base", "HEAD^1", "HEAD^2"], { cwd: wt })
        .stdout.trim();
      corruptObject(
        repo.dir,
        repo.git(["rev-parse", `${base}^{tree}`], { cwd: wt }).stdout.trim(),
      );
    }
    const { goalChangeEvidenceErrors } = await commitTaskRepos(
      runtime,
      alpha.slug,
      ensured.path,
      "settle",
      { captureMergeLoss: true },
    );
    expect(
      goalChangeEvidenceErrors.map((error) => error.prefix).sort(),
    ).toEqual(projects.map((repo) => `${path.basename(repo.dir)}/`).sort());
  });
});
