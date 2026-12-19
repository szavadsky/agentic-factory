import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { dispatch } from "../../src/cli/dispatch.js";
import { acquireRunLock } from "../../src/cli/lock.js";
import { canonicalPath } from "../../src/core/fs.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { task } from "../kernel/helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
} from "../kernel/s2-helpers.js";

async function run(args: string[]): Promise<{
  code: number;
  out: string;
  err: string;
}> {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...parts: unknown[]) => {
    logs.push(parts.map(String).join(" "));
  };
  console.error = (...parts: unknown[]) => {
    errors.push(parts.map(String).join(" "));
  };
  try {
    const code = await dispatch(args);
    return { code, out: logs.join("\n"), err: errors.join("\n") };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

function taskWorktree(runtime: KernelRuntime, slug: string): string {
  const dir = path.join(
    runtime.paths.worktreeRoot,
    `${path.basename(runtime.paths.goalDir)}-tasks`,
    slug,
  );
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  return dir;
}

async function markMerged(runtime: KernelRuntime, slug: string): Promise<void> {
  await runtime.store.writeTask(task(slug));
  await runtime.store.records.append(
    { iteration: 1, step: "merge", round: 1, actor: "script", slug },
    { ok: true },
  );
}

/** Replaces the run config's sessions block so clean has a keepRuns to apply. */
function configureSessions(repoDir: string): void {
  const file = path.join(repoDir, ".factory", "run.yaml");
  const run = yaml.parse(fs.readFileSync(file, "utf8")) as Record<
    string,
    unknown
  >;
  run.sessions = {
    dir: `../${path.basename(repoDir)}-sessions`,
    keepRuns: 1,
    retention: "short",
  };
  fs.writeFileSync(file, yaml.stringify(run), "utf8");
}

describe("factory clean", () => {
  it.skipIf(process.platform === "win32")(
    "removes terminal worktrees, temp files and old sessions, and keeps live work",
    async () => {
      const goal = setupFlowRepo({ goal: "clean-demo" });
      try {
        configureSessions(goal.repo.dir);
        goal.repo.commit("sessions config");
        const runtime = await makeRuntime(goal.repo, goal.goal, {});

        const scratch = path.join(
          runtime.paths.worktreeRoot,
          `${goal.goal}-merge`,
        );
        goal.repo.createWorktree("merge-scratch", scratch);

        const merged = taskWorktree(runtime, "merged");
        goal.repo.createWorktree(`factory-task/${goal.goal}/merged`, merged);
        await markMerged(runtime, "merged");

        const ready = taskWorktree(runtime, "ready");
        goal.repo.createWorktree(`factory-task/${goal.goal}/ready`, ready);
        await runtime.store.writeTask(task("ready"));

        const dirty = taskWorktree(runtime, "dirty");
        goal.repo.createWorktree(`factory-task/${goal.goal}/dirty`, dirty);
        await markMerged(runtime, "dirty");
        fs.writeFileSync(path.join(dirty, "uncommitted.txt"), "keep me\n");

        fs.writeFileSync(
          path.join(goal.goalDir, "plan.md.tmp.123.abc"),
          "left over\n",
        );
        const hiddenTemp = path.join(
          goal.goalDir,
          ".plan.md.tmp.123.1700000000000.abcdef012345",
        );
        fs.writeFileSync(hiddenTemp, "left over\n");
        const lookalike = path.join(goal.goalDir, "notes.tmp.md");
        fs.writeFileSync(lookalike, "keep me\n");
        const mailboxTemp = path.join(goal.goalDir, "mailbox", ".tmp");
        fs.mkdirSync(mailboxTemp, { recursive: true });
        fs.writeFileSync(path.join(mailboxTemp, "left.tmp"), "left over\n");

        const sessionRoot = path.join(runtime.paths.sessionsDir, goal.goal);
        for (const name of [
          "20260101T000000-aaa",
          "20260102T000000-bbb",
          "20260103T000000-ccc",
        ]) {
          fs.mkdirSync(path.join(sessionRoot, name), { recursive: true });
        }

        const result = await run([
          "clean",
          "--repo",
          goal.repo.dir,
          "--goal",
          goal.goal,
        ]);
        expect(result.err).toBe("");
        expect(result.code).toBe(0);
        expect(fs.existsSync(scratch)).toBe(false);
        expect(fs.existsSync(merged)).toBe(false);
        expect(fs.existsSync(ready)).toBe(true);
        expect(fs.existsSync(dirty)).toBe(false);
        expect(
          fs.existsSync(path.join(goal.goalDir, "plan.md.tmp.123.abc")),
        ).toBe(false);
        expect(fs.existsSync(hiddenTemp)).toBe(false);
        expect(fs.existsSync(mailboxTemp)).toBe(false);
        expect(fs.existsSync(lookalike)).toBe(true);
        expect(fs.readdirSync(path.join(sessionRoot)).sort()).toEqual([
          "20260103T000000-ccc",
        ]);
        expect(result.out).toContain(`removed worktree: ${scratch}`);
        expect(result.out).toContain(`removed worktree: ${merged}`);
        expect(result.out).toContain(
          `clean: 3 worktree(s), 3 temp file(s), 2 session run(s) removed under ${goal.goalDir}`,
        );

        const again = await run([
          "clean",
          "--repo",
          goal.repo.dir,
          "--goal",
          goal.goal,
        ]);
        expect(again.code).toBe(0);
        expect(again.out).toContain(
          "clean: 0 worktree(s), 0 temp file(s), 0 session run(s)",
        );
      } finally {
        cleanupFlowRepo(goal.repo);
      }
    },
    60_000,
  );

  it.skipIf(process.platform === "win32")(
    "keeps a landed goal's dirty checkout and reports why",
    async () => {
      const goal = setupFlowRepo({ goal: "clean-landed" });
      try {
        const runtime = await makeRuntime(goal.repo, goal.goal, {});
        const checkout = runtime.paths.goalCheckout;
        fs.writeFileSync(path.join(checkout, "landed.txt"), "landed\n");
        goal.repo.git(["add", "landed.txt"], { cwd: checkout });
        goal.repo.git(["commit", "-m", "landed work"], { cwd: checkout });
        goal.repo.git([
          "merge",
          "--no-ff",
          "-m",
          `merge ${goal.goal}`,
          `factory/${goal.goal}`,
        ]);
        fs.writeFileSync(path.join(checkout, "wip.txt"), "wip\n");

        const result = await run([
          "clean",
          "--repo",
          goal.repo.dir,
          "--goal",
          goal.goal,
        ]);
        expect(result.code).toBe(0);
        expect(result.err).toBe("");
        expect(fs.existsSync(checkout)).toBe(true);
        expect(result.out).toContain(
          `kept worktree: ${canonicalPath(checkout)} (uncommitted work)`,
        );
      } finally {
        cleanupFlowRepo(goal.repo);
      }
    },
    60_000,
  );

  it("resolves the session root from --run-config", async () => {
    const goal = setupFlowRepo({ goal: "demo" });
    try {
      configureSessions(goal.repo.dir);
      goal.repo.commit("sessions config");
      const altPath = path.join(goal.repo.dir, ".factory", "alt.yaml");
      const runConfig = yaml.parse(
        fs.readFileSync(
          path.join(goal.repo.dir, ".factory", "run.yaml"),
          "utf8",
        ),
      ) as Record<string, unknown>;
      runConfig.sessions = {
        dir: `../${path.basename(goal.repo.dir)}-alt-sessions`,
        keepRuns: 1,
        retention: "short",
      };
      fs.writeFileSync(altPath, yaml.stringify(runConfig), "utf8");
      const configs = loadConfigs(goal.repo.dir, { runConfigPath: altPath });
      const paths = resolveGoalPaths(configs, goal.repo.dir, "demo");
      const sessionRoot = path.join(paths.sessionsDir, "demo");
      for (const name of ["20260101T000000-aaa", "20260102T000000-bbb"]) {
        fs.mkdirSync(path.join(sessionRoot, name), { recursive: true });
      }

      const result = await run([
        "clean",
        "--repo",
        goal.repo.dir,
        "--goal",
        "demo",
        "--run-config",
        altPath,
      ]);
      expect(result.code).toBe(0);
      expect(result.err).toBe("");
      expect(fs.readdirSync(sessionRoot)).toEqual(["20260102T000000-bbb"]);
      expect(result.out).toContain("1 session run(s)");
    } finally {
      cleanupFlowRepo(goal.repo);
    }
  }, 30_000);

  it("refuses while the goal is running", async () => {
    const goal = setupFlowRepo({ goal: "demo" });
    try {
      const runtime = await makeRuntime(goal.repo, goal.goal, {});
      const lock = acquireRunLock(goal.repo.dir, "goal-demo", {
        runtimeDir: path.join(runtime.paths.worktreeRoot, ".factory-runtime"),
      });
      expect(lock).not.toBeNull();
      try {
        const result = await run([
          "clean",
          "--repo",
          goal.repo.dir,
          "--goal",
          goal.goal,
        ]);
        expect(result.code).toBe(1);
        expect(result.err).toContain("already running");
      } finally {
        lock!.release();
      }
    } finally {
      cleanupFlowRepo(goal.repo);
    }
  }, 60_000);

  it("fails for a goal with no artifact directory", async () => {
    const goal = setupFlowRepo({ goal: "demo" });
    try {
      const result = await run([
        "clean",
        "--repo",
        goal.repo.dir,
        "--goal",
        "ghost",
      ]);
      expect(result.code).toBe(1);
      expect(result.err).toContain('goal "ghost" has no directory');
    } finally {
      cleanupFlowRepo(goal.repo);
    }
  }, 30_000);
});
