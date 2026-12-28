import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  TEST_DURATIONS_PATH_ENV,
  emptyTestDurations,
  normalizeTestFile,
  readTestDurations,
  recordTestTimings,
  resolveTestDurationsPath,
  testDurationsPath,
  writeTestDurations,
} from "../../src/core/test-durations.js";
import { makeTmp } from "../helpers/tmp.js";

function git(args: string[], cwd: string): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

describe("test duration persistence", () => {
  it("shares one store across worktrees of a repo and separates unrelated packages", () => {
    const root = makeTmp("test-durations-path-");
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "worktree");
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(path.join(repo, "plugins", "pkg"), { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });
    fs.mkdirSync(elsewhere, { recursive: true });
    git(["init", "-q"], repo);
    git(["config", "user.name", "Test"], repo);
    git(["config", "user.email", "test@example.com"], repo);
    fs.writeFileSync(path.join(repo, "README.md"), "fixture\n");
    git(["add", "README.md"], repo);
    git(["commit", "-q", "-m", "base"], repo);
    git(["worktree", "add", "-q", "-b", "task", worktree], repo);
    fs.mkdirSync(path.join(worktree, "plugins", "pkg"), { recursive: true });

    const mainStore = testDurationsPath(path.join(repo, "plugins", "pkg"));
    const worktreeStore = testDurationsPath(
      path.join(worktree, "plugins", "pkg"),
    );
    expect(worktreeStore).toBe(mainStore);
    expect(testDurationsPath(elsewhere)).not.toBe(mainStore);
    expect(testDurationsPath(path.join(repo, "other"))).not.toBe(mainStore);
  });

  it("merges Bun's timing file into the store with the run's host slowdown", () => {
    const root = makeTmp("test-durations-store-");
    const store = path.join(root, "durations.json");
    const timings = path.join(root, "timings.json");
    writeTestDurations(store, {
      version: 1,
      files: { "old.test.ts": { durationMs: 5_000, hostSlowdown: 1 } },
    });
    fs.writeFileSync(
      timings,
      JSON.stringify({
        version: 1,
        files: {
          "./test/a.test.ts": 1234,
          "test/b.test.ts": 0,
          "test/c.test.ts": "bad",
          "test/d.test.ts": -5,
        },
      }),
    );

    expect(
      recordTestTimings({
        storePath: store,
        timingsPath: timings,
        hostSlowdown: 2.5,
      }),
    ).toBe(2);
    const saved = readTestDurations(store);
    expect(saved.files["old.test.ts"]).toEqual({
      durationMs: 5_000,
      hostSlowdown: 1,
    });
    expect(saved.files["test/a.test.ts"]).toEqual({
      durationMs: 1234,
      hostSlowdown: 2.5,
    });
    expect(saved.files["test/b.test.ts"]).toEqual({
      durationMs: 1,
      hostSlowdown: 2.5,
    });
    expect(saved.files["test/c.test.ts"]).toBeUndefined();
    expect(saved.files["test/d.test.ts"]).toBeUndefined();
    expect(normalizeTestFile(".\\test\\a.test.ts")).toBe("test/a.test.ts");
  });

  it("reads a missing store as empty history and rejects malformed JSON", () => {
    const root = makeTmp("test-durations-read-");
    expect(readTestDurations(path.join(root, "absent.json"))).toEqual(
      emptyTestDurations(),
    );
    const bad = path.join(root, "bad.json");
    fs.writeFileSync(bad, "{not json");
    expect(() => readTestDurations(bad)).toThrow("not JSON");
    const broken = path.join(root, "broken.json");
    fs.writeFileSync(broken, JSON.stringify({ version: 1, files: "nope" }));
    expect(() => readTestDurations(broken)).toThrow("files object");
    const mixed = path.join(root, "mixed.json");
    fs.writeFileSync(
      mixed,
      JSON.stringify({
        version: 1,
        files: {
          "ok.test.ts": { durationMs: 10, hostSlowdown: 2 },
          "bad.test.ts": { durationMs: -1, hostSlowdown: 2 },
        },
      }),
    );
    expect(readTestDurations(mixed).files).toEqual({
      "ok.test.ts": { durationMs: 10, hostSlowdown: 2 },
    });
  });

  it("resolves an explicit durations path and falls back on a blank or missing one", () => {
    const root = makeTmp("test-durations-env-");
    const pkg = path.join(root, "pkg");
    fs.mkdirSync(pkg, { recursive: true });

    expect(
      resolveTestDurationsPath(pkg, {
        [TEST_DURATIONS_PATH_ENV]: "  /tmp/custom.json  ",
      }),
    ).toBe("/tmp/custom.json");
    expect(
      resolveTestDurationsPath(pkg, { [TEST_DURATIONS_PATH_ENV]: "   " }),
    ).toBe(testDurationsPath(pkg));
    expect(resolveTestDurationsPath(pkg, {})).toBe(testDurationsPath(pkg));
  });
});
