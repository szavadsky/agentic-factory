import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GitArtifactWriter } from "../../src/kernel/store-git-writer.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";

/** Number of git processes Git's trace emitted after a byte offset. */
function tracedStarts(tracePath: string, offset: number): number {
  const bytes = fs.readFileSync(tracePath).subarray(offset);
  return [...bytes.toString("utf8").matchAll(/"event":"start"/g)].length;
}

async function measure<T>(
  tracePath: string,
  fn: () => Promise<T>,
): Promise<{ value: T; starts: number }> {
  const offset = fs.existsSync(tracePath) ? fs.statSync(tracePath).size : 0;
  const value = await fn();
  return { value, starts: tracedStarts(tracePath, offset) };
}

describe("GitArtifactWriter git process budget", () => {
  it("spends at most three git processes on a tracked or new artifact write", async () => {
    const repo = createTmpRepo();
    const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "store-trace-"));
    const tracePath = path.join(traceDir, "event.jsonl");
    const root = path.join(repo.dir, ".factory/artifacts/demo");
    fs.mkdirSync(root, { recursive: true });
    const writer = new GitArtifactWriter(
      repo.dir,
      ".factory/artifacts",
      undefined,
      async () => {},
    );
    const previous = process.env.GIT_TRACE2_EVENT;
    try {
      // Warm the per-checkout identity probe and establish a tracked artifact.
      fs.writeFileSync(path.join(root, "notes.txt"), "one\n");
      await writer.commit("demo");
      process.env.GIT_TRACE2_EVENT = tracePath.split(path.sep).join("/");
      fs.writeFileSync(tracePath, "");

      fs.writeFileSync(path.join(root, "notes.txt"), "two\n");
      const modified = await measure(tracePath, () => writer.commit("demo"));
      expect(modified.value).toMatch(/^[0-9a-f]{40}$/);
      expect(modified.value).toBe(
        repo.git(["rev-parse", "HEAD"]).stdout.trim(),
      );
      expect(modified.starts).toBeLessThanOrEqual(3);

      fs.writeFileSync(path.join(root, "fresh.txt"), "new\n");
      const created = await measure(tracePath, () => writer.commit("demo"));
      expect(created.value).toMatch(/^[0-9a-f]{40}$/);
      expect(created.value).toBe(repo.git(["rev-parse", "HEAD"]).stdout.trim());
      expect(created.starts).toBeLessThanOrEqual(3);

      const unchanged = await measure(tracePath, () => writer.commit("demo"));
      expect(unchanged.value).toBeNull();
      expect(unchanged.starts).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = previous;
      repo.cleanup();
      fs.rmSync(traceDir, { recursive: true, force: true });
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
