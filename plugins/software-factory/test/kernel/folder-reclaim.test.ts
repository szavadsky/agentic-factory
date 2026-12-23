import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claimLock, processIdentity, releaseLock } from "@osdlc/file-lock";
import { stringify as stringifyYaml } from "yaml";
import {
  LaunchFolderSession,
  launchFolderPath,
  launchIdentityFor,
} from "../../src/kernel/agent/launch-folder.js";
import {
  goalLaunchFoldersDir,
  listGoalLaunchFolders,
} from "../../src/kernel/agent/launch-folder-list.js";
import { removeFolderSync } from "../../src/kernel/agent/launch-folder-store.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  reclaimTaskTree,
  sweepWorktrees,
  taskWorktreesRoot,
} from "../../src/kernel/worktree.js";
import { reclaimStateFor } from "../../src/kernel/worktree/sweep.js";
import { makeTmp } from "../helpers/tmp.js";
import { terminalRecord } from "./drive-action.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function prepareFolder(
  runtime: KernelRuntime,
  meta: { step: string; slug?: string; architect?: string },
): string {
  const identity = launchIdentityFor(runtime, meta);
  const session = new LaunchFolderSession({
    runtime,
    identity,
    step: meta.step,
    promptName: meta.step,
    outcomePath: path.join(
      runtime.paths.recordsDir,
      `00001-i1-${meta.slug ?? meta.step}-${meta.step}-r1`,
      "outcome.yaml",
    ),
    cwd: runtime.paths.goalCheckout,
    meta: {
      iteration: 1,
      round: 1,
      ...(meta.slug !== undefined ? { slug: meta.slug } : {}),
      ...(meta.architect !== undefined ? { architect: meta.architect } : {}),
    },
    library: runtime.prompts,
  });
  session.render("Task work.\n", {
    task_path: "/g/tasks/a.md",
    plan_path: "/g/plan.md",
    worktree: runtime.paths.goalCheckout,
  });
  return session.folderPath;
}

describe("launch folder reclaim at terminal fact", () => {
  it("reclaims merged, finished and cancelled task folders without relaunch and keeps parked/active ones", async () => {
    const { repo, goal } = setupFlowRepo({ goal: "folder-reclaim-demo" });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const createBranch = (slug: string) => {
        repo.createWorktree(
          `factory-task/${goal}/${slug}`,
          taskWorktreesRoot(runtime, slug),
        );
      };

      createBranch("merged");
      await writeTask(runtime, task("merged"));
      const mergedImplement = prepareFolder(runtime, {
        step: "implement",
        slug: "merged",
      });
      const mergedReview = prepareFolder(runtime, {
        step: "review",
        slug: "merged",
      });
      await terminalRecord(runtime, "merged", "merge");

      createBranch("finished");
      await writeTask(
        runtime,
        task("finished", { kind: "spike", flow: "spike" }),
      );
      const finishedFolder = prepareFolder(runtime, {
        step: "implement",
        slug: "finished",
      });
      await terminalRecord(runtime, "finished", "finish");

      createBranch("cancelled");
      await writeTask(runtime, task("cancelled"));
      const cancelledFolder = prepareFolder(runtime, {
        step: "implement",
        slug: "cancelled",
      });
      await terminalRecord(runtime, "cancelled", "cancel");

      createBranch("parked");
      await writeTask(runtime, task("parked"));
      const parkedFolder = prepareFolder(runtime, {
        step: "implement",
        slug: "parked",
      });
      await terminalRecord(runtime, "parked", "park");

      createBranch("active");
      await writeTask(runtime, task("active"));
      const activeFolder = prepareFolder(runtime, {
        step: "implement",
        slug: "active",
      });

      const mergedTree = fs.realpathSync.native(
        taskWorktreesRoot(runtime, "merged"),
      );
      expect(await reclaimTaskTree(runtime, "merged")).toEqual([mergedTree]);
      expect(fs.existsSync(mergedImplement)).toBe(false);
      expect(fs.existsSync(mergedReview)).toBe(false);
      expect(
        repo.git([
          "rev-parse",
          "--verify",
          "--quiet",
          `refs/heads/factory-task/${goal}/merged`,
        ]).code,
      ).toBe(0);

      await reclaimTaskTree(runtime, "finished");
      expect(fs.existsSync(finishedFolder)).toBe(false);

      await reclaimTaskTree(runtime, "cancelled");
      expect(fs.existsSync(cancelledFolder)).toBe(false);

      expect(await reclaimTaskTree(runtime, "parked")).toEqual([]);
      expect(fs.existsSync(parkedFolder)).toBe(true);
      expect(fs.existsSync(taskWorktreesRoot(runtime, "parked"))).toBe(true);

      expect(await reclaimTaskTree(runtime, "active")).toEqual([]);
      expect(fs.existsSync(activeFolder)).toBe(true);

      expect(await reclaimTaskTree(runtime, "merged")).toEqual([]);
      expect(await sweepWorktrees(runtime)).toEqual([]);
      expect(fs.existsSync(parkedFolder)).toBe(true);
      expect(fs.existsSync(activeFolder)).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("keeps a terminal task's folder while any record for the task is open", async () => {
    const { repo, goal } = setupFlowRepo({ goal: "folder-reclaim-demo" });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      await writeTask(runtime, task("merged"));
      const folder = prepareFolder(runtime, {
        step: "implement",
        slug: "merged",
      });
      await terminalRecord(runtime, "merged", "merge");
      const open = await runtime.store.startRecord({
        iteration: 1,
        slug: "merged",
        step: "review",
        round: 1,
        actor: "agent",
      });

      await reclaimTaskTree(runtime, "merged");
      expect(fs.existsSync(folder)).toBe(true);
      await sweepWorktrees(runtime);
      expect(fs.existsSync(folder)).toBe(true);

      await open.finish({ ok: true });
      await reclaimTaskTree(runtime, "merged");
      expect(fs.existsSync(folder)).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("deduplicates a live prepare lock failure and retries at the next terminal fact", async () => {
    const { repo, goal } = setupFlowRepo({ goal: "folder-reclaim-demo" });
    const warnings: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation(
      (...args: unknown[]) => {
        warnings.push(args.map(String).join(" "));
      },
    );
    let locked: { lockPath: string; token: string } | undefined;
    try {
      const runtime = await makeRuntime(repo, goal, {});
      await writeTask(runtime, task("locked"));
      const folder = prepareFolder(runtime, {
        step: "implement",
        slug: "locked",
      });
      await terminalRecord(runtime, "locked", "merge");

      await writeTask(runtime, task("other"));
      const otherFolder = prepareFolder(runtime, {
        step: "implement",
        slug: "other",
      });
      await terminalRecord(runtime, "other", "cancel");

      const lockPath = path.join(folder, ".prepare.lock");
      const startedAt = processIdentity(process.pid);
      const claim = claimLock(
        lockPath,
        {
          pid: process.pid,
          host: os.hostname(),
          ...(startedAt !== null ? { startedAt } : {}),
        },
        { isStale: () => false },
      );
      expect(claim.ok).toBe(true);
      if (!claim.ok) return;
      locked = { lockPath, token: claim.token };

      expect(() => removeFolderSync(folder)).toThrow(/prepare already in/);

      await reclaimTaskTree(runtime, "locked");
      expect(fs.existsSync(folder)).toBe(true);
      expect(reclaimStateFor(runtime).failed.has("locked")).toBe(true);
      const reported = () =>
        warnings.filter((line) => line.includes(folder)).length;
      expect(reported()).toBe(1);

      await reclaimTaskTree(runtime, "other");
      expect(fs.existsSync(otherFolder)).toBe(false);
      expect(fs.existsSync(folder)).toBe(true);
      expect(reported()).toBe(1);

      releaseLock(locked.lockPath, locked.token);
      locked = undefined;

      await reclaimTaskTree(runtime, "other");
      expect(fs.existsSync(folder)).toBe(false);
      expect(reclaimStateFor(runtime).failed.has("locked")).toBe(false);
      expect(reported()).toBe(1);
    } finally {
      warn.mockRestore();
      if (locked) releaseLock(locked.lockPath, locked.token);
      cleanupFlowRepo(repo);
    }
  }, 90_000);

  const posixOnly = process.platform !== "win32" ? it : it.skip;
  posixOnly(
    "preserves manifest.yaml when deleting a step fails so retry still identifies the owner",
    async () => {
      const { repo, goal } = setupFlowRepo({ goal: "folder-reclaim-demo" });
      const warnings: string[] = [];
      const warn = spyOn(console, "warn").mockImplementation(
        (...args: unknown[]) => {
          warnings.push(args.map(String).join(" "));
        },
      );
      let stepsDir = "";
      try {
        const runtime = await makeRuntime(repo, goal, {});
        await writeTask(runtime, task("stuck"));
        const folder = prepareFolder(runtime, {
          step: "implement",
          slug: "stuck",
        });
        await terminalRecord(runtime, "stuck", "merge");
        stepsDir = path.join(folder, "steps");

        fs.chmodSync(stepsDir, 0o555);
        await reclaimTaskTree(runtime, "stuck");
        expect(fs.existsSync(folder)).toBe(true);
        expect(fs.existsSync(path.join(folder, "manifest.yaml"))).toBe(true);
        expect(reclaimStateFor(runtime).failed.has("stuck")).toBe(true);

        fs.chmodSync(stepsDir, 0o755);
        stepsDir = "";
        await reclaimTaskTree(runtime, "stuck");
        expect(fs.existsSync(folder)).toBe(false);
        expect(reclaimStateFor(runtime).failed.has("stuck")).toBe(false);
      } finally {
        warn.mockRestore();
        if (stepsDir && fs.existsSync(stepsDir)) fs.chmodSync(stepsDir, 0o755);
        cleanupFlowRepo(repo);
      }
    },
    90_000,
  );

  posixOnly(
    "keeps slug in failed when folder reclaim succeeds but worktree reclaim fails",
    async () => {
      const { repo, goal } = setupFlowRepo({ goal: "folder-reclaim-demo" });
      const warnings: string[] = [];
      const warn = spyOn(console, "warn").mockImplementation(
        (...args: unknown[]) => {
          warnings.push(args.map(String).join(" "));
        },
      );
      let wtParent = "";
      try {
        const runtime = await makeRuntime(repo, goal, {});
        const wt = taskWorktreesRoot(runtime, "split");
        repo.createWorktree(`factory-task/${goal}/split`, wt);
        wtParent = path.dirname(wt);
        await writeTask(runtime, task("split"));
        const folder = prepareFolder(runtime, {
          step: "implement",
          slug: "split",
        });
        await terminalRecord(runtime, "split", "merge");

        fs.chmodSync(wtParent, 0o555);
        expect(await reclaimTaskTree(runtime, "split")).toEqual([]);
        expect(fs.existsSync(folder)).toBe(false);
        expect(fs.existsSync(wt)).toBe(true);
        expect(reclaimStateFor(runtime).failed.has("split")).toBe(true);

        fs.chmodSync(wtParent, 0o755);
        wtParent = "";
        expect(await reclaimTaskTree(runtime, "split")).toEqual([wt]);
        expect(fs.existsSync(wt)).toBe(false);
        expect(reclaimStateFor(runtime).failed.has("split")).toBe(false);
      } finally {
        warn.mockRestore();
        if (wtParent && fs.existsSync(wtParent)) fs.chmodSync(wtParent, 0o755);
        cleanupFlowRepo(repo);
      }
    },
    90_000,
  );
});

describe("launch folder sweep for goal-level roles and safety guards", () => {
  it("keeps goal-level role folders while active or blocked, reclaims them when done, and ignores invalid manifests", async () => {
    const { repo, goal } = setupFlowRepo({ goal: "folder-sweep-demo" });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const architectFolder = prepareFolder(runtime, {
        step: "architect",
        architect: "main",
      });
      const pmFolder = prepareFolder(runtime, {
        step: "pm",
        architect: "main",
      });
      await writeTask(runtime, task("parked"));
      const parkedFolder = prepareFolder(runtime, {
        step: "implement",
        slug: "parked",
      });
      await terminalRecord(runtime, "parked", "park");

      const otherGoalFolder = launchFolderPath(runtime.paths, {
        kind: "architect",
        goal: "other-goal",
        owner: "main",
      });
      fs.mkdirSync(otherGoalFolder, { recursive: true });
      fs.writeFileSync(
        path.join(otherGoalFolder, "manifest.yaml"),
        stringifyYaml({
          version: 1,
          identity: { kind: "architect", goal: "other-goal", owner: "main" },
        }),
      );

      const goalRoot = goalLaunchFoldersDir(runtime.paths);
      const corruptDir = path.join(goalRoot, "000000000000");
      fs.mkdirSync(corruptDir, { recursive: true });
      fs.writeFileSync(path.join(corruptDir, "manifest.yaml"), "{broken: [");

      const forgedDir = path.join(goalRoot, "ffffffffffff");
      fs.mkdirSync(forgedDir, { recursive: true });
      fs.writeFileSync(
        path.join(forgedDir, "manifest.yaml"),
        stringifyYaml({
          version: 1,
          identity: { kind: "task", goal, slug: "merged", step: "implement" },
        }),
      );
      await writeTask(runtime, task("merged"));
      await terminalRecord(runtime, "merged", "merge");

      const listed = listGoalLaunchFolders(runtime.paths).map(
        (entry) => entry.folderPath,
      );
      expect(listed).toContain(architectFolder);
      expect(listed).toContain(pmFolder);
      expect(listed).toContain(parkedFolder);
      expect(listed).not.toContain(corruptDir);
      expect(listed).not.toContain(forgedDir);

      await sweepWorktrees(runtime);
      expect(fs.existsSync(architectFolder)).toBe(true);
      expect(fs.existsSync(pmFolder)).toBe(true);
      expect(fs.existsSync(parkedFolder)).toBe(true);
      expect(fs.existsSync(otherGoalFolder)).toBe(true);
      expect(fs.existsSync(corruptDir)).toBe(true);
      expect(fs.existsSync(forgedDir)).toBe(true);

      await runtime.store.records.append(
        { iteration: 1, step: "architect", round: 1, actor: "agent" },
        {
          outcome: outcome({ summary: "blocked on owner", decision: "block" }),
        },
      );
      await sweepWorktrees(runtime);
      expect(fs.existsSync(architectFolder)).toBe(true);
      expect(fs.existsSync(pmFolder)).toBe(true);

      const openPm = await runtime.store.startRecord({
        iteration: 2,
        step: "pm",
        round: 1,
        actor: "agent",
      });
      await runtime.store.records.append(
        { iteration: 2, step: "architect", round: 1, actor: "agent" },
        { outcome: outcome({ summary: "goal met", decision: "done" }) },
      );
      await sweepWorktrees(runtime);
      expect(fs.existsSync(architectFolder)).toBe(false);
      expect(fs.existsSync(pmFolder)).toBe(true);
      expect(fs.existsSync(parkedFolder)).toBe(true);

      await openPm.finish({ ok: true });
      await sweepWorktrees(runtime);
      expect(fs.existsSync(pmFolder)).toBe(false);
      expect(fs.existsSync(parkedFolder)).toBe(true);
      expect(fs.existsSync(otherGoalFolder)).toBe(true);
      expect(fs.existsSync(corruptDir)).toBe(true);
      expect(fs.existsSync(forgedDir)).toBe(true);

      expect(await sweepWorktrees(runtime)).toEqual([]);
      expect(fs.existsSync(parkedFolder)).toBe(true);
      expect(fs.existsSync(otherGoalFolder)).toBe(true);
      expect(fs.existsSync(corruptDir)).toBe(true);
      expect(fs.existsSync(forgedDir)).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("returns false cleanly when removing a missing launch folder", () => {
    const root = makeTmp("factory-folder-rm-");
    try {
      expect(removeFolderSync(path.join(root, "missing"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
