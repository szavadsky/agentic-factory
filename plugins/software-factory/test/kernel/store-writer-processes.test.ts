import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { GitArtifactWriter } from "../../src/kernel/store-git-writer.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";

/** Count Git process starts in the trace emitted since a byte offset. */
function tracedStarts(
  tracePath: string,
  offset: number,
): { total: number; maintenance: number } {
  const bytes = fs.readFileSync(tracePath).subarray(offset);
  let total = 0;
  let maintenance = 0;
  for (const line of bytes.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line) as { event?: unknown; argv?: unknown };
    if (event.event !== "start") continue;
    total++;
    const argv = Array.isArray(event.argv)
      ? event.argv.filter((arg): arg is string => typeof arg === "string")
      : [];
    if (argv.includes("maintenance") && argv.includes("run")) maintenance++;
  }
  return { total, maintenance };
}

async function measure<T>(
  tracePath: string,
  fn: () => Promise<T>,
): Promise<{ value: T; total: number; maintenance: number }> {
  const offset = fs.existsSync(tracePath) ? fs.statSync(tracePath).size : 0;
  const value = await fn();
  return { value, ...tracedStarts(tracePath, offset) };
}

describe("GitArtifactWriter git process budget", () => {
  it("spends exactly 2/3/2/1 git processes (modified/new/deleted/unchanged) and no auto maintenance in a default-config checkout", async () => {
    const tmpRoot = makeTmp("store-writer-processes-");
    const repoDir = path.join(tmpRoot, "repo");
    const tracePath = path.join(tmpRoot, "event.jsonl");
    const emptyConfig = path.join(tmpRoot, "empty-gitconfig");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(emptyConfig, "");
    const gitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const git = (args: string[]): string => {
      const result = spawnSync("git", ["-C", repoDir, ...args], {
        encoding: "utf8",
        env: gitEnv,
      });
      if (result.status !== 0) {
        throw new Error(
          `git ${args.join(" ")} failed (${result.status}): ${result.stderr}`,
        );
      }
      return result.stdout;
    };
    const headSha = () => git(["rev-parse", "HEAD"]).trim();
    const root = path.join(repoDir, ".factory/artifacts/demo");
    fs.mkdirSync(root, { recursive: true });
    const writer = new GitArtifactWriter(
      repoDir,
      ".factory/artifacts",
      undefined,
      async () => {},
    );
    const previousTrace = process.env.GIT_TRACE2_EVENT;
    const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
    const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
    try {
      // Build a plain default-config repo: maintenance.auto stays unset.
      const init = spawnSync("git", ["init", repoDir], {
        encoding: "utf8",
        env: gitEnv,
      });
      if (init.status !== 0) {
        throw new Error(`git init failed (${init.status}): ${init.stderr}`);
      }
      git(["config", "user.name", "Test User"]);
      git(["config", "user.email", "test@example.com"]);
      expect(
        spawnSync(
          "git",
          ["-C", repoDir, "config", "--get", "maintenance.auto"],
          {
            encoding: "utf8",
            env: gitEnv,
          },
        ).status,
      ).not.toBe(0);

      process.env.GIT_CONFIG_GLOBAL = emptyConfig;
      process.env.GIT_CONFIG_NOSYSTEM = "1";
      // Warm the per-checkout identity probe and establish a tracked artifact.
      fs.writeFileSync(path.join(root, "notes.txt"), "one\n");
      await writer.commit("demo");
      process.env.GIT_TRACE2_EVENT = tracePath.split(path.sep).join("/");
      fs.writeFileSync(tracePath, "");

      fs.writeFileSync(path.join(root, "notes.txt"), "two\n");
      const modified = await measure(tracePath, () => writer.commit("demo"));
      expect(modified.value).toMatch(/^[0-9a-f]{40}$/);
      expect(modified.value).toBe(headSha());
      expect(modified.total).toBe(2);
      expect(modified.maintenance).toBe(0);

      fs.writeFileSync(path.join(root, "fresh.txt"), "new\n");
      const created = await measure(tracePath, () => writer.commit("demo"));
      expect(created.value).toMatch(/^[0-9a-f]{40}$/);
      expect(created.value).toBe(headSha());
      expect(created.total).toBe(3);
      expect(created.maintenance).toBe(0);

      fs.unlinkSync(path.join(root, "fresh.txt"));
      const deleted = await measure(tracePath, () => writer.commit("demo"));
      expect(deleted.value).toMatch(/^[0-9a-f]{40}$/);
      expect(deleted.value).toBe(headSha());
      expect(deleted.total).toBe(2);
      expect(deleted.maintenance).toBe(0);

      const unchanged = await measure(tracePath, () => writer.commit("demo"));
      expect(unchanged.value).toBeNull();
      expect(unchanged.total).toBe(1);
      expect(unchanged.maintenance).toBe(0);
    } finally {
      if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = previousTrace;
      if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
      if (previousNoSystem === undefined)
        delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
      removeTree(tmpRoot);
    }
  }, 60_000);

  it("commits renames and deletions whole and drops an added-then-deleted entry", async () => {
    const repo = createTmpRepo();
    const root = path.join(repo.dir, ".factory/artifacts/demo");
    fs.mkdirSync(root, { recursive: true });
    const writer = new GitArtifactWriter(
      repo.dir,
      ".factory/artifacts",
      undefined,
      async () => {},
    );
    const status = () => repo.git(["status", "--porcelain"]).stdout.trim();
    const head = () => repo.git(["rev-parse", "HEAD"]).stdout.trim();
    try {
      fs.writeFileSync(path.join(root, "before.txt"), "one\n");
      const initial = await writer.commit("demo");
      expect(initial).toMatch(/^[0-9a-f]{40}$/);
      expect(status()).toBe("");

      fs.renameSync(
        path.join(root, "before.txt"),
        path.join(root, "after.txt"),
      );
      const renamed = await writer.commit("demo");
      expect(renamed).toMatch(/^[0-9a-f]{40}$/);
      expect(renamed).toBe(head());
      expect(status()).toBe("");
      expect(fs.existsSync(path.join(root, "after.txt"))).toBe(true);
      expect(fs.existsSync(path.join(root, "before.txt"))).toBe(false);

      fs.unlinkSync(path.join(root, "after.txt"));
      const deleted = await writer.commit("demo");
      expect(deleted).toMatch(/^[0-9a-f]{40}$/);
      expect(deleted).toBe(head());
      expect(status()).toBe("");
      expect(fs.existsSync(path.join(root, "after.txt"))).toBe(false);

      const stagedPath = path.join(root, "staged.txt");
      fs.writeFileSync(stagedPath, "staged\n");
      repo.git(["add", ".factory/artifacts/demo/staged.txt"]);
      fs.unlinkSync(stagedPath);
      expect(repo.git(["status", "--porcelain"]).stdout).toContain("AD");
      const dropped = await writer.commit("demo");
      expect(dropped).toBeNull();
      expect(status()).toBe("");
      expect(fs.existsSync(stagedPath)).toBe(false);

      const basePath = path.join(root, "base.txt");
      fs.writeFileSync(basePath, "base\n");
      expect(await writer.commit("demo")).toMatch(/^[0-9a-f]{40}$/);
      expect(status()).toBe("");
      const headBeforeMm = head();

      fs.writeFileSync(basePath, "staged change\n");
      repo.git(["add", ".factory/artifacts/demo/base.txt"]);
      fs.writeFileSync(basePath, "base\n");
      expect(repo.git(["status", "--porcelain"]).stdout).toContain("MM");
      const reverted = await writer.commit("demo");
      expect(reverted).toBeNull();
      expect(head()).toBe(headBeforeMm);
    } finally {
      repo.cleanup();
    }
  }, 60_000);
});
