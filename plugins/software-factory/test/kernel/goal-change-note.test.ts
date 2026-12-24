import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { goalChangeNote } from "../../src/kernel/goal-change-note.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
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
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  runTaskSteps,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const mentions = (prompt: string, line: string) =>
  prompt.split(line).length - 1;

interface TurnScript {
  files: Record<string, string>;
  patch?: Record<string, unknown>;
  prompt?: string;
}

/** A flow task whose implement turns scripted files and outcomes as given. */
async function flowTask() {
  const flow = setupFlowRepo({
    identity: { name: "Kernel Test", email: "kernel@test" },
  });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(flow.repo, flow.goal, { fake: harness });
  const beta = task("beta");
  await writeTask(runtime, beta);
  const prompts: string[] = [];
  const script = (turn: TurnScript) =>
    harness.script((req, ctx) => {
      prompts.push(promptWithFolder(req));
      for (const [name, content] of Object.entries(turn.files))
        fs.writeFileSync(path.join(req.cwd!, name), content);
      ctx.writeOutcome(
        outcome({
          summary: "done",
          changeSummary: "change beta",
          ...turn.patch,
        }),
      );
      return fakeTurnResult(req);
    });
  const wt = (await ensureTaskWorktree(runtime, beta)).path;
  return { flow, runtime, beta, wt, prompts, script };
}

/** A task whose sync conflict resolution kept its own beta.txt over the goal's. */
async function syncLostGoalChange() {
  const t = await flowTask();
  t.script({ files: { "beta.txt": "task\n" } });
  await runTaskSteps(t.runtime, t.beta, ["implement"]);
  const goalCommit = commitIn(
    t.flow.repo,
    goalCheckout(t.flow.repo, t.flow.goal),
    "beta.txt",
    "goal\n",
    "goal owns beta",
  );
  t.script({ files: { "beta.txt": "task\n" } });
  await runTaskSteps(t.runtime, t.beta, ["implement"]);
  const line = `\`beta.txt\` no longer carries goal commit ${goalCommit.slice(0, 10)}`;
  return { ...t, goalCommit, line };
}

describe("goal change note after a merge that lost a goal change", () => {
  it("names the change on the next reviewer and author turns until a delivery settles it", async () => {
    const t = await syncLostGoalChange();
    try {
      t.prompts.length = 0;
      t.script({
        files: {},
        patch: { verdict: "changes", findings: ["add a second file"] },
      });
      await runTaskSteps(t.runtime, t.beta, ["review"]);
      expect(mentions(t.prompts[0]!, t.line)).toBe(1);

      t.prompts.length = 0;
      t.script({ files: { "second.txt": "second\n" } });
      await runTaskSteps(t.runtime, t.beta, ["implement"]);
      expect(mentions(t.prompts[0]!, t.line)).toBe(1);

      t.prompts.length = 0;
      t.script({ files: {}, patch: { verdict: "approve" } });
      await runTaskSteps(t.runtime, t.beta, ["review"]);
      expect(mentions(t.prompts[0]!, t.line)).toBe(0);

      const records = await t.runtime.store.listRecords();
      expect(
        records.filter(
          (record) => record.step === "sync" || record.step === "park",
        ),
      ).toEqual([]);
      expect(
        await goalChangeNote(t.runtime, records, t.beta.slug, t.wt),
      ).toEqual({ changes: [], lines: [] });
    } finally {
      cleanupFlowRepo(t.flow.repo);
    }
  });

  it("records a resolve step's merge loss for the next turn", async () => {
    const flow = setupFlowRepo({
      identity: { name: "Kernel Test", email: "kernel@test" },
    });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(flow.repo, flow.goal, { fake: harness });
    const beta = task("beta");
    await writeTask(runtime, beta);
    try {
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "task\n");
        ctx.writeOutcome(outcome({ summary: "done", changeSummary: "beta" }));
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, beta, ["implement"]);
      const goalCommit = commitIn(
        flow.repo,
        goalCheckout(flow.repo, flow.goal),
        "beta.txt",
        "goal\n",
        "goal owns beta",
      );
      const prompts: string[] = [];
      harness.script((req, ctx) => {
        prompts.push(promptWithFolder(req));
        fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "task\n");
        ctx.writeOutcome(
          outcome({ summary: "resolved", changeSummary: "keep beta" }),
        );
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, beta, ["resolve"]);
      expect(prompts).toHaveLength(1);
      prompts.length = 0;
      harness.script((req, ctx) => {
        prompts.push(promptWithFolder(req));
        ctx.writeOutcome(
          outcome({
            summary: "approved",
            verdict: "approve",
            changeSummary: "approve beta",
          }),
        );
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, beta, ["review"]);
      const line = `\`beta.txt\` no longer carries goal commit ${goalCommit.slice(0, 10)}`;
      expect(mentions(prompts[0]!, line)).toBe(1);
    } finally {
      cleanupFlowRepo(flow.repo);
    }
  });

  it("stops naming a restored change and one the goal head adopts", async () => {
    const restored = await syncLostGoalChange();
    try {
      const records = await restored.runtime.store.listRecords();
      fs.writeFileSync(path.join(restored.wt, "beta.txt"), "goal\n");
      restored.flow.repo.git(["add", "beta.txt"], { cwd: restored.wt });
      restored.flow.repo.git(["commit", "-m", "restore goal"], {
        cwd: restored.wt,
      });
      expect(
        await goalChangeNote(
          restored.runtime,
          records,
          restored.beta.slug,
          restored.wt,
        ),
      ).toEqual({ changes: [], lines: [] });
    } finally {
      cleanupFlowRepo(restored.flow.repo);
    }

    const adopted = await syncLostGoalChange();
    try {
      const records = await adopted.runtime.store.listRecords();
      commitIn(
        adopted.flow.repo,
        goalCheckout(adopted.flow.repo, adopted.flow.goal),
        "beta.txt",
        "task\n",
        "goal adopts task beta",
      );
      expect(
        await goalChangeNote(
          adopted.runtime,
          records,
          adopted.beta.slug,
          adopted.wt,
        ),
      ).toEqual({ changes: [], lines: [] });
    } finally {
      cleanupFlowRepo(adopted.flow.repo);
    }
  });
});

describe("goal change note post-loss predicates and evidence retry", () => {
  it("clears a post-loss blend and a restore matching the merge's goal after the goal advances", async () => {
    const blended = await syncLostGoalChange();
    try {
      const records = await blended.runtime.store.listRecords();
      fs.writeFileSync(path.join(blended.wt, "beta.txt"), "blend\n");
      blended.flow.repo.git(["add", "beta.txt"], { cwd: blended.wt });
      blended.flow.repo.git(["commit", "-m", "blend goal and task"], {
        cwd: blended.wt,
      });
      expect(
        await goalChangeNote(
          blended.runtime,
          records,
          blended.beta.slug,
          blended.wt,
        ),
      ).toEqual({ changes: [], lines: [] });
    } finally {
      cleanupFlowRepo(blended.flow.repo);
    }

    const advanced = await syncLostGoalChange();
    try {
      commitIn(
        advanced.flow.repo,
        goalCheckout(advanced.flow.repo, advanced.flow.goal),
        "beta.txt",
        "goal2\n",
        "goal advances beta",
      );
      const records = await advanced.runtime.store.listRecords();
      const noted = await goalChangeNote(
        advanced.runtime,
        records,
        advanced.beta.slug,
        advanced.wt,
      );
      expect(noted.changes).toEqual([`${advanced.goalCommit} beta.txt`]);
      fs.writeFileSync(path.join(advanced.wt, "beta.txt"), "goal\n");
      advanced.flow.repo.git(["add", "beta.txt"], { cwd: advanced.wt });
      advanced.flow.repo.git(["commit", "-m", "restore merge goal"], {
        cwd: advanced.wt,
      });
      expect(
        await goalChangeNote(
          advanced.runtime,
          records,
          advanced.beta.slug,
          advanced.wt,
        ),
      ).toEqual({ changes: [], lines: [] });
    } finally {
      cleanupFlowRepo(advanced.flow.repo);
    }
  });
});

describe("goal change note merge-loss rendering cases", () => {
  it("does not name a blend or a clean merge, nor a later deliberate delete", async () => {
    const blend = await flowTask();
    try {
      blend.script({ files: { "f.txt": "a\ntask\nc\n" } });
      await runTaskSteps(blend.runtime, blend.beta, ["implement"]);
      commitIn(
        blend.flow.repo,
        goalCheckout(blend.flow.repo, blend.flow.goal),
        "f.txt",
        "a\ngoal\nc\n",
        "goal changes f",
      );
      blend.script({ files: { "f.txt": "a\ntask+goal\nc\n" } });
      await runTaskSteps(blend.runtime, blend.beta, ["implement"]);
      const records = await blend.runtime.store.listRecords();
      expect(
        await goalChangeNote(blend.runtime, records, blend.beta.slug, blend.wt),
      ).toEqual({ changes: [], lines: [] });
    } finally {
      cleanupFlowRepo(blend.flow.repo);
    }

    const clean = await flowTask();
    try {
      clean.script({ files: { "a.txt": "task\n" } });
      await runTaskSteps(clean.runtime, clean.beta, ["implement"]);
      commitIn(
        clean.flow.repo,
        goalCheckout(clean.flow.repo, clean.flow.goal),
        "beta.txt",
        "goal\n",
        "goal adds beta",
      );
      clean.script({ files: { "a.txt": "task2\n" } });
      await runTaskSteps(clean.runtime, clean.beta, ["implement"]);
      fs.rmSync(path.join(clean.wt, "beta.txt"));
      clean.flow.repo.git(["add", "-A"], { cwd: clean.wt });
      clean.flow.repo.git(["commit", "-m", "task deletes beta"], {
        cwd: clean.wt,
      });
      const records = await clean.runtime.store.listRecords();
      expect(
        await goalChangeNote(clean.runtime, records, clean.beta.slug, clean.wt),
      ).toEqual({ changes: [], lines: [] });
    } finally {
      cleanupFlowRepo(clean.flow.repo);
    }
  });

  it("passes with a note when git evidence for the tree is unreadable", async () => {
    const t = await syncLostGoalChange();
    try {
      const tree = t.flow.repo
        .git(["rev-parse", "HEAD^{tree}"], { cwd: t.wt })
        .stdout.trim();
      const object = path.join(
        t.flow.repo.dir,
        ".git",
        "objects",
        tree.slice(0, 2),
        tree.slice(2),
      );
      fs.chmodSync(object, 0o644);
      fs.writeFileSync(object, "corrupt-not-a-git-object\n");
      const records = await t.runtime.store.listRecords();
      const note = await goalChangeNote(t.runtime, records, t.beta.slug, t.wt);
      expect(note.changes).toEqual([]);
      expect(note.lines).toHaveLength(1);
      expect(note.lines[0]).toContain("unreadable");
      expect(note.lines[0]).not.toContain("\n");
    } finally {
      cleanupFlowRepo(t.flow.repo);
    }
  });

  it("names a base file's dropped goal edit on the next turn", async () => {
    const t = await flowTask();
    try {
      commitIn(
        t.flow.repo,
        goalCheckout(t.flow.repo, t.flow.goal),
        "f.txt",
        "base\n",
        "base f",
      );
      t.script({ files: { "f.txt": "task\n" } });
      await runTaskSteps(t.runtime, t.beta, ["implement"]);
      const goalCommit = commitIn(
        t.flow.repo,
        goalCheckout(t.flow.repo, t.flow.goal),
        "f.txt",
        "goal\n",
        "goal edits f",
      );
      t.script({ files: { "f.txt": "task\n" } });
      await runTaskSteps(t.runtime, t.beta, ["implement"]);
      t.prompts.length = 0;
      t.script({
        files: {},
        patch: { verdict: "changes", findings: ["needs work"] },
      });
      await runTaskSteps(t.runtime, t.beta, ["review"]);
      const line = `\`f.txt\` no longer carries goal commit ${goalCommit.slice(0, 10)}`;
      expect(mentions(t.prompts[0]!, line)).toBe(1);
    } finally {
      cleanupFlowRepo(t.flow.repo);
    }
  });

  it("prefixes a sibling repo's lost path in the line", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const sibling = projects[1]!;
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRepoSetRuntime(projects, goal, {
        fake: harness,
      });
      const alpha = task("alpha");
      await writeTask(runtime, alpha);
      const ensured = await ensureTaskWorktree(runtime, alpha);
      const primaryWt = ensured.repos[0]!.path;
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
          outcome({ summary: "resolved", changeSummary: "keep task clash" }),
        );
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, alpha, ["implement"]);
      const records = await runtime.store.listRecords();
      const note = await goalChangeNote(
        runtime,
        records,
        alpha.slug,
        primaryWt,
      );
      const change = `${goalHead} ${path.basename(sibling.dir)}/clash.txt`;
      expect(note.changes).toEqual([change]);
      expect(note.lines[0]).toContain(
        `${path.basename(sibling.dir)}/clash.txt`,
      );
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  });
});
