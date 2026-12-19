import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import { runSchemaCheck, type SchemaRun } from "../helpers/schema-run.js";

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

const VALID_OUTCOME = "status: done\nsummary: landed\n";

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
    fs.rmSync(path.join(base, ".factory"), { recursive: true, force: true });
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
    fs.rmSync(tree, { recursive: true, force: true });
    fs.rmSync(artifacts, { recursive: true, force: true });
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
  }, 60_000);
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
            "status: shipped\n",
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
      fs.rmSync(path.join(tree, "plugins"), { recursive: true, force: true });
    }
  });
}
