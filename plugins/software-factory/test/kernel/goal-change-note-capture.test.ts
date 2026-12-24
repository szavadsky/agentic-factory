import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { goalChangeNote } from "../../src/kernel/goal-change-note.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { commitIn } from "./base-sync-helpers.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  runTaskSteps,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("goal change note merge-loss evidence capture", () => {
  it("retries merge evidence that was unreadable at capture", async () => {
    const flow = setupFlowRepo({
      identity: { name: "Kernel Test", email: "kernel@test" },
    });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(flow.repo, flow.goal, { fake: harness });
    const beta = task("beta");
    await writeTask(runtime, beta);
    const wt = (await ensureTaskWorktree(runtime, beta)).path;
    try {
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "task\n");
        ctx.writeOutcome(outcome({ summary: "done", changeSummary: "beta" }));
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, beta, ["implement"]);
      const taskHead = flow.repo
        .git(["rev-parse", "HEAD"], { cwd: wt })
        .stdout.trim();
      const goalCommit = commitIn(
        flow.repo,
        goalCheckout(flow.repo, flow.goal),
        "beta.txt",
        "goal\n",
        "goal owns beta",
      );
      const base = flow.repo
        .git(["merge-base", taskHead, goalCommit], { cwd: wt })
        .stdout.trim();
      const baseTree = flow.repo
        .git(["rev-parse", `${base}^{tree}`], { cwd: wt })
        .stdout.trim();
      const object = path.join(
        flow.repo.dir,
        ".git",
        "objects",
        baseTree.slice(0, 2),
        baseTree.slice(2),
      );
      const savedBytes = fs.readFileSync(object);
      const savedMode = fs.statSync(object).mode & 0o777;
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "task\n");
        ctx.writeOutcome(outcome({ summary: "done", changeSummary: "beta" }));
        fs.chmodSync(object, 0o644);
        fs.writeFileSync(object, "corrupt-not-a-git-object\n");
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, beta, ["implement"]);
      const records = await runtime.store.listRecords();
      expect(
        records.some(
          (record) => (record.goalChangeEvidenceErrors?.length ?? 0) > 0,
        ),
      ).toBe(true);
      const unreadable = await goalChangeNote(runtime, records, beta.slug, wt);
      expect(unreadable.changes).toEqual([]);
      expect(unreadable.lines).toHaveLength(1);
      expect(unreadable.lines[0]).toContain("unreadable");
      fs.writeFileSync(object, savedBytes);
      fs.chmodSync(object, savedMode);
      const retried = await goalChangeNote(runtime, records, beta.slug, wt);
      expect(retried.changes).toEqual([`${goalCommit} beta.txt`]);
      expect(retried.lines).toHaveLength(1);
      fs.writeFileSync(path.join(wt, "beta.txt"), "goal\n");
      flow.repo.git(["add", "beta.txt"], { cwd: wt });
      flow.repo.git(["commit", "-m", "restore goal"], { cwd: wt });
      expect(await goalChangeNote(runtime, records, beta.slug, wt)).toEqual({
        changes: [],
        lines: [],
      });
    } finally {
      cleanupFlowRepo(flow.repo);
    }
  });
});
