import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync, removeTreeSync } from "../../src/core/fs-retry.js";
import { resolveSchemaRoots, schemaCheck } from "../../src/schema-check.js";
import { gateArtifactRoot } from "../../src/kernel/gate-roots.js";
import { runSchemaCheck, type SchemaRun } from "../helpers/schema-run.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";

const PACKAGE_ROOT = path.join(import.meta.dir, "..", "..");

const VALID_TASK = `---
slug: demo.task
title: Demo task
kind: task
flow: implement-review
deps: []
scope:
  - "src/**"
---

done when: the demo works
`;

const VALID_OUTCOME =
  "version: 2\nending:\n  ending: integrate\nsummary: landed\n";

/**
 * A branch that drops a run-config key and migrates its run config, beside
 * the base checkout that still carries the key. Tree-owned files (repo/run
 * config) validate from FACTORY_TREE_ROOT; artifact files
 * (tasks, class, outcomes) validate from FACTORY_REPO_ROOT.
 */
let tree: string;
let artifacts: string;

function writeInto(base: string, rel: string, content: string): void {
  const file = path.join(base, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function freshTwoRoots(options?: {
  treeMutate?: () => void;
  artifactsMutate?: () => void;
}): void {
  for (const base of [tree, artifacts]) {
    removeTreeSync(path.join(base, ".factory"));
  }
  // The migrated tree: repo and run configs without the key.
  writeInto(tree, ".factory/repo.yaml", "baseBranch: main\n");
  writeInto(tree, ".factory/run.yaml", "aliases: {}\n");
  // The base checkout: unmigrated tree-owned files, valid artifact files.
  writeInto(artifacts, ".factory/repo.yaml", "baseBranch: 42\n");
  writeInto(artifacts, ".factory/run.yaml", "aliases: {}\ndroppedKey: 1\n");
  writeInto(
    artifacts,
    ".factory/artifacts/demo/tasks/demo.task.md",
    VALID_TASK,
  );
  writeInto(
    artifacts,
    ".factory/artifacts/demo/class.yaml",
    "class: task\nslug: demo.task\n",
  );
  writeInto(
    artifacts,
    ".factory/artifacts/demo/records/00001-i1-demo.task-implement-r1/outcome.yaml",
    VALID_OUTCOME,
  );
  options?.treeMutate?.();
  options?.artifactsMutate?.();
}

async function twoRootRun(
  extra?: Record<string, string | undefined>,
): Promise<SchemaRun> {
  return runSchemaCheck(PACKAGE_ROOT, {
    FACTORY_REPO_ROOT: artifacts,
    FACTORY_TREE_ROOT: tree,
    FACTORY_RUN_CONFIG: undefined,
    ...extra,
  });
}

describe("tree under test", () => {
  beforeAll(() => {
    tree = makeTmp("schema-tree-");
    artifacts = makeTmp("schema-artifacts-");
  });

  afterAll(() => {
    removeTreeSync(tree);
    removeTreeSync(artifacts);
  });
  registerTreeUnderTestPart1();
  registerTreeUnderTestPart2();
});

function registerTreeUnderTestPart1(): void {
  it("ignores the artifact checkout's unmigrated tree-owned files", async () => {
    freshTwoRoots();
    const result = await twoRootRun();
    expect(result.code).toBe(0);
    expect(result.output).toContain(tree);
    expect(result.output).toContain(artifacts);
  });

  it("fails on a stale key in the tree's run config, naming the file", async () => {
    const stale = path.join(tree, ".factory", "run.yaml");
    freshTwoRoots({
      treeMutate: () =>
        writeInto(tree, ".factory/run.yaml", "aliases: {}\ndroppedKey: 1\n"),
    });
    const result = await twoRootRun();
    expect(result.code).toBe(1);
    expect(result.output).toContain(stale);
  });

  it("validates the repo config from the tree", async () => {
    // The artifact checkout's invalid repo.yaml is ignored ...
    freshTwoRoots();
    expect((await twoRootRun()).code).toBe(0);
    // ... while the tree's invalid repo.yaml fails, naming the tree file.
    const repoFile = path.join(tree, ".factory", "repo.yaml");
    freshTwoRoots({
      treeMutate: () =>
        writeInto(tree, ".factory/repo.yaml", "baseBranch: 42\n"),
    });
    const result = await twoRootRun();
    expect(result.code).toBe(1);
    expect(result.output).toContain(repoFile);
  });
}

function registerTreeUnderTestPart2(): void {
  it.skipIf(process.platform === "win32")(
    "still validates tasks and outcomes from the artifact checkout",
    async () => {
      freshTwoRoots({
        artifactsMutate: () =>
          writeInto(
            artifacts,
            ".factory/artifacts/demo/records/00001-i1-demo.task-implement-r1/outcome.yaml",
            "version: 2\nstatus: shipped\n",
          ),
      });
      const result = await twoRootRun();
      expect(result.code).toBe(1);
      expect(result.output).toContain(
        path.join(artifacts, ".factory", "artifacts"),
      );
    },
  );

  it("resolves a relative FACTORY_RUN_CONFIG under the tree", async () => {
    freshTwoRoots({
      treeMutate: () => writeInto(tree, "ops/current.yaml", "aliases: 7\n"),
    });
    const result = await twoRootRun({ FACTORY_RUN_CONFIG: "ops/current.yaml" });
    expect(result.code).toBe(1);
    expect(result.output).toContain(path.join(tree, "ops", "current.yaml"));
  });

  it("validates the tree's rotation-policy.yaml when present", async () => {
    const policyRel = "plugins/self-improve/config/rotation-policy.yaml";
    const policyPath = path.join(tree, policyRel);
    freshTwoRoots({
      treeMutate: () =>
        writeInto(
          tree,
          policyRel,
          "dimensions:\n  - { id: d1, slug: S1, layer: launch, location: --repo, hold: rotate, values: [{ name: a }] }\norder: [d1]\nrelativeCost: { impl: 1 }\n",
        ),
    });
    try {
      expect((await twoRootRun()).code).toBe(0);
      writeInto(
        tree,
        policyRel,
        "dimensions: []\norder: [ghost]\nrelativeCost: {}\n",
      );
      const bad = await twoRootRun();
      expect(bad.code).toBe(1);
      expect(bad.output).toContain(policyPath);
    } finally {
      removeTreeSync(path.join(tree, "plugins"));
    }
  });

  it("validates the tree's self-improve process.yaml when present", async () => {
    const overlayRel = "plugins/self-improve/config/process.yaml";
    freshTwoRoots({
      treeMutate: () => writeInto(tree, overlayRel, "projectType: software\n"),
    });
    try {
      expect((await twoRootRun()).code).toBe(0);
      writeInto(tree, overlayRel, "recordsGrant: assess\n");
      const bad = await twoRootRun();
      expect(bad.code).toBe(1);
      expect(bad.output).toContain(path.join(tree, overlayRel));
    } finally {
      removeTreeSync(path.join(tree, "plugins"));
    }
  });
}

describe("direct schema-validation run", () => {
  it("resolves the tree under test and the base artifact checkout", async () => {
    const repo = createTmpRepo();
    try {
      repo.writeFile(".gitignore", ".factory/artifacts\n");
      repo.writeFile(".factory/repo.yaml", "baseBranch: main\n");
      repo.writeFile(".factory/run.yaml", "aliases: {}\n");
      repo.writeFile(
        ".factory/artifacts/demo/class.yaml",
        "class: task\nslug: demo.task\n",
      );
      repo.commit("base checkout with artifacts");
      const worktree = repo.createWorktree("task-branch");
      fs.writeFileSync(
        path.join(worktree, ".factory", "run.yaml"),
        "aliases: {}\ndroppedKey: 1\n",
      );
      const pkg = path.join(worktree, "plugins", "software-factory");
      fs.mkdirSync(pkg, { recursive: true });
      const realWorktree = fs.realpathSync.native(worktree);
      const realRepoDir = fs.realpathSync.native(repo.dir);
      const roots = await resolveSchemaRoots(pkg, {});
      expect(fs.realpathSync.native(roots.treeRoot)).toBe(realWorktree);
      expect(fs.realpathSync.native(roots.artifactRoot)).toBe(realRepoDir);
      // With only FACTORY_REPO_ROOT set, the tree still resolves to the
      // worktree under test and artifacts to the base checkout.
      const repoOnlyRoots = await resolveSchemaRoots(pkg, {
        FACTORY_REPO_ROOT: repo.dir,
      });
      expect(fs.realpathSync.native(repoOnlyRoots.treeRoot)).toBe(realWorktree);
      expect(fs.realpathSync.native(repoOnlyRoots.artifactRoot)).toBe(
        realRepoDir,
      );
      // Empty env vars behave like unset vars.
      const emptyEnvRoots = await resolveSchemaRoots(pkg, {
        FACTORY_REPO_ROOT: "",
        FACTORY_TREE_ROOT: "",
      });
      expect(fs.realpathSync.native(emptyEnvRoots.treeRoot)).toBe(
        fs.realpathSync.native(roots.treeRoot),
      );
      expect(fs.realpathSync.native(emptyEnvRoots.artifactRoot)).toBe(
        fs.realpathSync.native(roots.artifactRoot),
      );
      expect(fs.realpathSync.native(emptyEnvRoots.treeRoot)).toBe(realWorktree);
      expect(fs.realpathSync.native(emptyEnvRoots.artifactRoot)).toBe(
        realRepoDir,
      );
      const result = await schemaCheck({
        packageRoot: pkg,
        artifactRoot: repoOnlyRoots.artifactRoot,
        treeRoot: repoOnlyRoots.treeRoot,
        runConfig: undefined,
      });
      const output = [...result.out, ...result.err].join("\n");
      expect(result.code).toBe(1);
      expect(output).toContain(
        fs.realpathSync.native(path.join(worktree, ".factory", "run.yaml")),
      );
    } finally {
      repo.cleanup();
    }
  });
});

describe("artifact checkout resolution", () => {
  it.skipIf(process.platform === "win32")(
    "retries a worktree list that fails on a half-written admin entry",
    async () => {
      const repo = createTmpRepo();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        repo.writeFile(".gitignore", ".factory/artifacts\n");
        repo.writeFile(".factory/repo.yaml", "baseBranch: main\n");
        repo.commit("base checkout with artifacts");
        const worktree = repo.createWorktree("task-branch");
        fs.mkdirSync(path.join(repo.dir, ".factory", "artifacts"), {
          recursive: true,
        });
        const worktreesDir = path.join(repo.dir, ".git", "worktrees");
        const entries = fs.readdirSync(worktreesDir);
        expect(entries).toHaveLength(1);
        const adminDir = path.join(worktreesDir, entries[0]!);
        const commondir = path.join(adminDir, "commondir");
        const original = fs.readFileSync(commondir, "utf8");
        const target = path.join(adminDir, "commondir.target");
        removeFileSync(commondir);
        fs.symlinkSync(target, commondir);
        timer = setTimeout(() => {
          fs.writeFileSync(target, original);
        }, 30);
        const resolved = await gateArtifactRoot(worktree);
        expect(fs.realpathSync.native(resolved)).toBe(
          fs.realpathSync.native(repo.dir),
        );
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        repo.cleanup();
      }
    },
  );
});

describe("missing named roots", () => {
  it("fails on a missing packageRoot and names it", async () => {
    const root = makeTmp("schema-missing-pkg-");
    const missing = path.join(root, "no-such-pkg");
    try {
      const result = await schemaCheck({
        packageRoot: missing,
        artifactRoot: root,
        treeRoot: root,
      });
      expect(result.code).toBe(1);
      expect(result.err.join("\n")).toContain(missing);
      expect(result.out.join("\n")).not.toContain(
        path.join(missing, "config", "process.yaml"),
      );
    } finally {
      removeTreeSync(root);
    }
  });

  it("fails on a missing treeRoot and names it", async () => {
    const root = makeTmp("schema-missing-tree-");
    const missing = path.join(root, "no-such-tree");
    try {
      const result = await schemaCheck({
        packageRoot: PACKAGE_ROOT,
        artifactRoot: root,
        treeRoot: missing,
      });
      expect(result.code).toBe(1);
      expect(result.err.join("\n")).toContain(missing);
      expect(result.out.join("\n")).not.toContain(
        path.join(missing, ".factory"),
      );
    } finally {
      removeTreeSync(root);
    }
  });

  it("fails on a missing artifactRoot and names it without duplicating tree", async () => {
    const root = makeTmp("schema-missing-art-");
    const missing = path.join(root, "no-such-artifacts");
    try {
      const result = await schemaCheck({
        packageRoot: PACKAGE_ROOT,
        artifactRoot: missing,
      });
      expect(result.code).toBe(1);
      expect(result.err).toHaveLength(1);
      expect(result.err[0]).toContain(missing);
      expect(result.out.join("\n")).not.toContain(
        path.join(missing, ".factory"),
      );
    } finally {
      removeTreeSync(root);
    }
  });

  it("fails when a named root is a file rather than a directory", async () => {
    const root = makeTmp("schema-file-root-");
    const file = path.join(root, "not-a-dir");
    fs.writeFileSync(file, "");
    try {
      const result = await schemaCheck({
        packageRoot: PACKAGE_ROOT,
        artifactRoot: root,
        treeRoot: file,
      });
      expect(result.code).toBe(1);
      expect(result.err.join("\n")).toContain(file);
    } finally {
      removeTreeSync(root);
    }
  });

  it("keeps an absent optional FACTORY_RUN_CONFIG as a printed line", async () => {
    const root = makeTmp("schema-absent-run-");
    const absent = path.join(root, "ops", "absent.yaml");
    try {
      const result = await schemaCheck({
        packageRoot: PACKAGE_ROOT,
        artifactRoot: root,
        treeRoot: root,
        runConfig: "ops/absent.yaml",
      });
      expect(result.code).toBe(0);
      expect(result.err).toEqual([]);
      expect(result.out.join("\n")).toContain(`not present: ${absent}`);
    } finally {
      removeTreeSync(root);
    }
  });
});
