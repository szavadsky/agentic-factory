import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { loadConfigs, repoConfigSchema } from "../../src/kernel/config.js";
import type { ContainmentConfig } from "../../src/kernel/types.js";
import {
  containmentSnapshot,
  containmentViolation,
  DEFAULT_CONTAINMENT_IGNORE,
  ensureTaskWorktree,
  resolveContainmentIgnore,
  taskWorktreesRoot,
} from "../../src/kernel/worktree.js";
import { combinedOutsideBreaches } from "../../src/kernel/worktree/containment-repos.js";
import { outsideWorktreesState } from "../../src/kernel/worktree/containment-state.js";
import type { ContainmentSnapshot } from "../../src/kernel/worktree/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { task } from "./helpers.js";
import {
  makeRepoSetRuntime,
  makeWorkspace,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";

function withTmpCombined(
  fn: (dir: string, worktrees: string[]) => void,
  worktreeRelPaths: readonly string[] = ["app", "lib"],
): void {
  const dir = makeTmp("containment-ignore-");
  try {
    const worktrees = worktreeRelPaths.map((rel) => {
      const abs = path.join(dir, rel);
      fs.mkdirSync(abs, { recursive: true });
      fs.writeFileSync(path.join(abs, "tracked.txt"), "ok\n");
      return abs;
    });
    fn(dir, worktrees);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeRel(root: string, rel: string, content = "x\n"): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function combinedSnapshot(
  combinedPath: string,
  worktrees: readonly string[],
  containment?: ContainmentConfig,
): ContainmentSnapshot {
  return {
    branch: "main",
    at: new Date().toISOString(),
    integration: "",
    root: { branch: "main", head: "", entries: [] },
    checkout: { branch: "main", head: "", entries: [] },
    worktrees: worktrees.map((wt) => ({
      repoRoot: wt,
      path: wt,
      branch: "main",
      head: "",
      entries: [],
    })),
    combined: {
      path: combinedPath,
      outside: outsideWorktreesState(combinedPath, worktrees, containment),
    },
  };
}

describe("repoConfigSchema containment", () => {
  it("accepts absent, empty, extending, and opt-out containment configs", () => {
    expect(repoConfigSchema.parse({}).containment).toBeUndefined();
    expect(repoConfigSchema.parse({ containment: {} }).containment).toEqual({});
    expect(
      repoConfigSchema.parse({ containment: { ignore: [] } }).containment,
    ).toEqual({ ignore: [] });
    expect(
      repoConfigSchema.parse({
        containment: {
          ignore: ["reports", "tmp/*.log"],
          ignoreDefaults: false,
        },
      }).containment,
    ).toEqual({
      ignore: ["reports", "tmp/*.log"],
      ignoreDefaults: false,
    });
  });

  it("rejects unknown keys, empty patterns, and non-boolean ignoreDefaults", () => {
    expect(
      repoConfigSchema.safeParse({ containment: { extra: true } }).success,
    ).toBe(false);
    expect(
      repoConfigSchema.safeParse({ containment: { ignore: [""] } }).success,
    ).toBe(false);
    expect(
      repoConfigSchema.safeParse({ containment: { ignoreDefaults: "false" } })
        .success,
    ).toBe(false);
  });
});

describe("DEFAULT_CONTAINMENT_IGNORE and resolveContainmentIgnore", () => {
  it("exports defaults and extends unless ignoreDefaults is explicitly false", () => {
    expect(DEFAULT_CONTAINMENT_IGNORE).toContain(".*");
    expect(DEFAULT_CONTAINMENT_IGNORE).toContain("node_modules");
    expect(DEFAULT_CONTAINMENT_IGNORE).toContain("__pycache__");
    expect(DEFAULT_CONTAINMENT_IGNORE).toContain("target");
    expect(DEFAULT_CONTAINMENT_IGNORE).toContain("bazel-*");

    expect(resolveContainmentIgnore()).toEqual(DEFAULT_CONTAINMENT_IGNORE);
    expect(resolveContainmentIgnore({})).toEqual(DEFAULT_CONTAINMENT_IGNORE);
    expect(resolveContainmentIgnore({ ignore: [] })).toEqual(
      DEFAULT_CONTAINMENT_IGNORE,
    );
    expect(
      resolveContainmentIgnore({ ignore: ["reports"], ignoreDefaults: true }),
    ).toEqual([...DEFAULT_CONTAINMENT_IGNORE, "reports"]);
    expect(resolveContainmentIgnore({ ignoreDefaults: false })).toEqual([]);
    expect(
      resolveContainmentIgnore({
        ignore: ["only-this"],
        ignoreDefaults: false,
      }),
    ).toEqual(["only-this"]);
  });
});

describe("combined-parent containment ignore walk", () => {
  it("ignores dot-prefixed entries and common ecosystem caches/build outputs with defaults", () => {
    withTmpCombined((dir, worktrees) => {
      // Pre-existing non-ignored directory containing a dot-prefixed cache.
      fs.mkdirSync(path.join(dir, "nested"), { recursive: true });
      const snap = combinedSnapshot(dir, worktrees);

      const defaultIgnoredFiles = [
        ".ruff_cache/CACHEDIR.TAG",
        ".cache/gate/junit-python.xml",
        ".pytest_cache/v/cache/nodeids",
        ".venv/bin/python",
        ".DS_Store",
        "nested/.hidden-dir/file.txt",
        "node_modules/pkg/index.js",
        "dist/bundle.js",
        "build/app.o",
        "coverage/lcov.info",
        "out/Main.class",
        "tsconfig.tsbuildinfo",
        "__pycache__/mod.cpython-312.pyc",
        "loose.pyc",
        "pkg.egg-info/PKG-INFO",
        "venv/pyvenv.cfg",
        "htmlcov/index.html",
        "target/debug/app",
        "bin/tool",
        "obj/Debug/app.dll",
        "cmake-build-debug/CMakeCache.txt",
        "CMakeFiles/3.28/CompilerIdC.c",
        "CMakeCache.txt",
        "TestResults/out.trx",
        "zig-out/bin/app",
        "bazel-bin/pkg/app",
        "Thumbs.db",
      ];
      for (const rel of defaultIgnoredFiles) writeRel(dir, rel);

      expect(combinedOutsideBreaches(snap)).toEqual([]);

      // A non-ignored stray file still breaches containment.
      writeRel(dir, "stray.txt", "oops\n");
      const breaches = combinedOutsideBreaches(snap);
      expect(breaches).toHaveLength(1);
      expect(breaches[0]).toContain("created stray.txt");
    });
  });

  it("applies segment vs relative-path glob rules without gitignore negation", () => {
    withTmpCombined((dir, worktrees) => {
      for (const sub of [
        "other/reports",
        "reports/nested",
        "sub/ab/nested",
        "sub/abc/nested",
        "nested",
      ]) {
        fs.mkdirSync(path.join(dir, sub), { recursive: true });
      }
      const containment: ContainmentConfig = {
        ignore: [
          "custom-cache",
          "reports/*.xml",
          "sub/a?c/**/*.tmp",
          "dir-only/",
          "!not-negated",
        ],
      };
      const snap = combinedSnapshot(dir, worktrees, containment);

      // Segment pattern without `/` matches at any depth and prunes dirs.
      writeRel(dir, "custom-cache/deep/file.txt");
      writeRel(dir, "nested/custom-cache/file.txt");
      // Relative-path pattern with `/` uses *, ?, ** per Bun.Glob.
      writeRel(dir, "reports/junit.xml");
      writeRel(dir, "sub/abc/nested/run.tmp");
      // Trailing `/` matches directories only.
      fs.mkdirSync(path.join(dir, "dir-only/sub"), { recursive: true });
      writeRel(dir, "dir-only/sub/item.txt");
      // Leading `!` is literal, not gitignore negation.
      writeRel(dir, "!not-negated");
      expect(combinedOutsideBreaches(snap, containment)).toEqual([]);

      // Non-matching relative paths and file matching dir-only/ still breach.
      writeRel(dir, "other/reports/junit.xml");
      writeRel(dir, "reports/nested/junit.xml");
      writeRel(dir, "sub/ab/nested/run.tmp");
      writeRel(dir, "nested/dir-only");
      writeRel(dir, "not-negated");

      const breaches = combinedOutsideBreaches(snap, containment);
      expect(breaches).toHaveLength(1);
      expect(breaches[0]).toContain("created other/reports/junit.xml");
      expect(breaches[0]).toContain("created reports/nested/junit.xml");
      expect(breaches[0]).toContain("created sub/ab/nested/run.tmp");
      expect(breaches[0]).toContain("created nested/dir-only");
      expect(breaches[0]).toContain("created not-negated");
    });
  });

  it("extends defaults on empty list and drops defaults only on ignoreDefaults: false", () => {
    withTmpCombined((dir, worktrees) => {
      const emptyExtend: ContainmentConfig = { ignore: [] };
      const snapExtend = combinedSnapshot(dir, worktrees, emptyExtend);
      writeRel(dir, ".cache/gate/junit.xml");
      writeRel(dir, "node_modules/pkg/index.js");
      expect(combinedOutsideBreaches(snapExtend, emptyExtend)).toEqual([]);
    });

    withTmpCombined((dir, worktrees) => {
      const optOut: ContainmentConfig = {
        ignoreDefaults: false,
        ignore: ["allowed-cache"],
      };
      const snapOptOut = combinedSnapshot(dir, worktrees, optOut);
      writeRel(dir, "allowed-cache/item.txt");
      expect(combinedOutsideBreaches(snapOptOut, optOut)).toEqual([]);

      // Built-in defaults no longer apply when ignoreDefaults is false.
      writeRel(dir, ".cache/gate/junit.xml");
      writeRel(dir, "node_modules/pkg/index.js");
      const now = outsideWorktreesState(dir, worktrees, optOut);
      expect(now.has(".cache/gate/junit.xml")).toBe(true);
      expect(now.has("node_modules/pkg/index.js")).toBe(true);
      expect(now.has("allowed-cache/item.txt")).toBe(false);
      const breaches = combinedOutsideBreaches(snapOptOut, optOut);
      expect(breaches).toHaveLength(1);
      expect(breaches[0]).toContain("outside the repo worktrees");
    });
  });

  it("does not prune worktree ancestor dirs matching ignore patterns", () => {
    withTmpCombined(
      (dir, worktrees) => {
        const snap = combinedSnapshot(dir, worktrees);
        writeRel(dir, "build/.cache/x.txt");
        expect(combinedOutsideBreaches(snap)).toEqual([]);

        // A stray file beside build/app still breaches even though `build` is in defaults.
        writeRel(dir, "build/stray.txt");
        const breaches = combinedOutsideBreaches(snap);
        expect(breaches).toHaveLength(1);
        expect(breaches[0]).toContain("created build/stray.txt");
      },
      ["build/app", "lib"],
    );
  });
});

describe("containmentSnapshot + containmentViolation with repo.yaml containment", () => {
  it("uses repo.yaml containment.ignore for combined parent while worktrees keep git-status semantics", async () => {
    const workspace = makeWorkspace(2, [
      { id: "readme", command: "test -f README.md" },
    ]);
    try {
      const app = workspace.projects[0]!;
      const existing = yaml.parse(app.readFile(".factory/repo.yaml")) as Record<
        string,
        unknown
      >;
      app.writeFile(
        ".factory/repo.yaml",
        yaml.stringify({
          ...existing,
          containment: { ignore: ["custom-reports/*.xml"] },
        }),
      );
      app.commit("configure containment ignore");

      const runtime = await makeRepoSetRuntime(
        workspace.projects,
        workspace.goal,
      );
      expect(loadConfigs(app.dir).repo.containment).toEqual({
        ignore: ["custom-reports/*.xml"],
      });
      const file = task("alpha");
      const ensured = await ensureTaskWorktree(runtime, file);
      const combined = taskWorktreesRoot(runtime, file.slug);
      const siblingPaths = runtime.repoPaths[1]!;

      // Pre-existing directory whose ignored file is created during the turn,
      // plus dot-prefixed cache directories created from scratch.
      fs.mkdirSync(path.join(combined, "custom-reports"), { recursive: true });
      const snapshot = await containmentSnapshot(runtime, ensured.path);
      writeRel(combined, ".ruff_cache/tag");
      writeRel(combined, ".cache/gate/junit-python.xml");
      writeRel(combined, "custom-reports/junit.xml");
      expect(
        await containmentViolation(
          runtime,
          ensured.path,
          ensured.branch,
          snapshot,
        ),
      ).toBeUndefined();

      // Repo worktree still honours .gitignore (not containment.ignore):
      // an untracked file matching repo-level containment.ignore inside the
      // integration checkout is still reported as an outside-change incident.
      writeRel(siblingPaths.goalCheckout, "custom-reports/junit.xml");
      const checkoutBreach = await containmentViolation(
        runtime,
        ensured.path,
        ensured.branch,
        snapshot,
      );
      expect(checkoutBreach).toBeUndefined();
      const incidents = (await runtime.store.listRecords()).filter(
        (r) => r.step === "containment",
      );
      expect(incidents).toHaveLength(1);
      expect(incidents[0]!.cause?.kind).toBe("outside-change");
      expect(incidents[0]!.cause?.detail).toContain(
        "files changed outside the worktree",
      );
      expect(incidents[0]!.cause?.detail).toContain("custom-reports/");
      fs.rmSync(path.join(siblingPaths.goalCheckout, "custom-reports"), {
        recursive: true,
        force: true,
      });

      // A non-ignored stray file at the combined parent still breaches.
      writeRel(combined, "stray.txt");
      const strayBreach = await containmentViolation(
        runtime,
        ensured.path,
        ensured.branch,
        snapshot,
      );
      expect(strayBreach).toContain("outside the repo worktrees");
      expect(strayBreach).toContain("created stray.txt");
    } finally {
      for (const repo of workspace.projects) cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("does not breach on a repo.yaml-ignored entry that existed before the snapshot and is modified during the turn", async () => {
    const workspace = makeWorkspace(2, [
      { id: "readme", command: "test -f README.md" },
    ]);
    try {
      const app = workspace.projects[0]!;
      const existing = yaml.parse(app.readFile(".factory/repo.yaml")) as Record<
        string,
        unknown
      >;
      app.writeFile(
        ".factory/repo.yaml",
        yaml.stringify({
          ...existing,
          containment: { ignore: ["custom-reports/*.xml"] },
        }),
      );
      app.commit("configure containment ignore");

      const runtime = await makeRepoSetRuntime(
        workspace.projects,
        workspace.goal,
      );
      const file = task("alpha");
      const ensured = await ensureTaskWorktree(runtime, file);
      const combined = taskWorktreesRoot(runtime, file.slug);

      // Ignored entry exists before the snapshot.
      writeRel(combined, "custom-reports/junit.xml", "before\n");
      const snapshot = await containmentSnapshot(runtime, ensured.path);

      // Modified during the turn.
      writeRel(combined, "custom-reports/junit.xml", "after\n");

      expect(
        await containmentViolation(
          runtime,
          ensured.path,
          ensured.branch,
          snapshot,
        ),
      ).toBeUndefined();
    } finally {
      for (const repo of workspace.projects) cleanupFlowRepo(repo);
    }
  }, 60_000);
});
