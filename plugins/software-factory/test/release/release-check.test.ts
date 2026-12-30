import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runLintGate } from "../../scripts/lint.js";
import { MANIFEST } from "../../scripts/plugin-manifest.js";
import {
  type PackFn,
  ROOT_PRODUCT_KEY,
  releaseCheckProblems,
} from "../../scripts/release-check.js";
import { removeFileSync, removeTreeSync } from "../../src/core/fs-retry.js";
import { SCRATCH_OWNER_FILE } from "../../src/core/scratch-owner.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { stubTools } from "../scripts/lint-helpers.js";

const MANIFEST_PATH = `plugins/software-factory/${MANIFEST}`;
const MANIFEST_TEXT = `{
  "name": "software-factory",
  "version": "2.0.0"
}
`;

const REQUIRED_CHANGELOG = [
  "# Changelog",
  "",
  "Intro.",
  "",
  "## 2.0.0 — 2026-12-17",
  "",
  "- Shipped.",
  "",
].join("\n");

const ROOT_PACKAGE = {
  name: "software-factory",
  version: "2.0.0",
  [ROOT_PRODUCT_KEY]: {},
  bin: { factory: "./plugins/software-factory/bin/factory.ts" },
  dependencies: { zod: "^4.6.7" },
  optionalDependencies: {},
};

/** A root install that matches its plugin, beside a release-ready changelog. */
const RELEASE_FILES: Record<string, string> = {
  [MANIFEST_PATH]: MANIFEST_TEXT,
  "CHANGELOG.md": REQUIRED_CHANGELOG,
  "CHANGELOG.unreleased/.gitkeep": "",
  "package.json": JSON.stringify(ROOT_PACKAGE),
  "plugins/software-factory/package.json": JSON.stringify({
    dependencies: ROOT_PACKAGE.dependencies,
    optionalDependencies: {},
  }),
  "plugins/software-factory/bin/factory.ts": "export {};\n",
  "plugins/software-factory/skills/run-factory/SKILL.md":
    "---\nname: run-factory\ndescription: Run it.\n---\n",
  "skills/run-factory/SKILL.md":
    "---\nname: run-factory\ndescription: Run it.\n---\n",
};

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    removeTreeSync(root);
  }
});

function makeTree(overrides: Record<string, string> = {}): string {
  const root = makeTmp("release-check-test-");
  roots.push(root);
  const files = { ...RELEASE_FILES, ...overrides };
  for (const [rel, content] of Object.entries(files)) {
    writeTmpFile(root, rel, content);
  }
  return root;
}

describe("releaseCheckProblems", () => {
  it("passes a clean release tree", () => {
    const root = makeTree();

    expect(
      releaseCheckProblems(root, { tags: ["v1.9.0"], skipPack: true }),
    ).toEqual([]);
    expect(
      releaseCheckProblems(root, { tagsFromGit: false, skipPack: true }),
    ).toEqual([]);
  });

  it("reports a version that does not beat the latest tag", () => {
    const root = makeTree();

    expect(
      releaseCheckProblems(root, {
        tags: ["v2.0.0", "v1.0.0"],
        skipPack: true,
      }),
    ).toEqual(["version 2.0.0 is not greater than existing tag v2.0.0"]);
  });

  it("reports a missing changelog section", () => {
    const oldChangelog = [
      "# Changelog",
      "",
      "## 1.9.0 — 2026-01-01",
      "",
      "- Old.",
      "",
    ].join("\n");
    const root = makeTree({ "CHANGELOG.md": oldChangelog });

    expect(releaseCheckProblems(root, { tags: [], skipPack: true })).toEqual([
      'CHANGELOG.md has no "## 2.0.0" section',
    ]);
  });

  it("reports leftover unreleased entries", () => {
    const root = makeTree({
      "CHANGELOG.unreleased/b.md": "- B.\n",
      "CHANGELOG.unreleased/a.md": "- A.\n",
    });

    expect(releaseCheckProblems(root, { tags: [], skipPack: true })).toEqual([
      'CHANGELOG.unreleased/ contains unreleased entry "a.md"',
      'CHANGELOG.unreleased/ contains unreleased entry "b.md"',
    ]);
  });

  it("skips version, changelog and leftover checks when syncOnly is set", () => {
    const root = makeTree({
      "CHANGELOG.md": "# Changelog\n",
      "CHANGELOG.unreleased/a.md": "- A.\n",
    });

    expect(
      releaseCheckProblems(root, { tags: ["v2.0.0"], syncOnly: true }),
    ).toEqual([]);
  });

  it("reports a missing root skills mirror when syncOnly is set", () => {
    const root = makeTree();
    removeTreeSync(path.join(root, "skills"));

    expect(releaseCheckProblems(root, { syncOnly: true })).toEqual([
      "skills/run-factory/SKILL.md is missing from the root mirror (copy of plugins/software-factory/skills/run-factory/SKILL.md)",
    ]);
  });

  it("reports a missing root package.json and still checks the skills mirror", () => {
    const root = makeTree({ "skills/run-factory/SKILL.md": "stale\n" });
    removeFileSync(path.join(root, "package.json"));

    const expected = [
      "missing root package.json",
      "skills/run-factory/SKILL.md differs from plugins/software-factory/skills/run-factory/SKILL.md",
    ];
    expect(releaseCheckProblems(root, { syncOnly: true })).toEqual(expected);
    expect(releaseCheckProblems(root, { tags: [], skipPack: true })).toEqual(
      expected,
    );
  });

  it("names a missing plugin package.json and still checks the root mirror", () => {
    const root = makeTree({ "skills/run-factory/SKILL.md": "stale\n" });
    removeFileSync(path.join(root, "plugins/software-factory/package.json"));

    expect(releaseCheckProblems(root, { syncOnly: true })).toEqual([
      "missing plugin package.json",
      "skills/run-factory/SKILL.md differs from plugins/software-factory/skills/run-factory/SKILL.md",
    ]);
  });

  it("still checks the root mirror when the plugin manifest is missing", () => {
    const root = makeTree({ "skills/run-factory/SKILL.md": "stale\n" });
    removeFileSync(path.join(root, MANIFEST_PATH));
    removeFileSync(path.join(root, "package.json"));

    expect(releaseCheckProblems(root, { syncOnly: true })).toEqual([
      `missing plugin manifest: ${MANIFEST_PATH}`,
      "missing root package.json",
      "skills/run-factory/SKILL.md differs from plugins/software-factory/skills/run-factory/SKILL.md",
    ]);
  });

  it("checks the root package mirror for one-line installs", () => {
    const drifted = makeTree({
      "package.json": JSON.stringify({
        name: "software-factory",
        version: "1.9.0",
        bin: { factory: "./plugins/software-factory/bin/missing.ts" },
        dependencies: { zod: "^3.0.0" },
        optionalDependencies: {},
      }),
      "plugins/software-factory/package.json": JSON.stringify({
        dependencies: { zod: "^4.6.7" },
        optionalDependencies: { yaml: "^2.9.1" },
      }),
    });
    removeTreeSync(path.join(drifted, "skills"));

    expect(releaseCheckProblems(drifted, { tags: [], skipPack: true })).toEqual(
      [
        "root package.json version 1.9.0 does not match plugin manifest version 2.0.0",
        `root package.json "${ROOT_PRODUCT_KEY}" is missing or not an object`,
        "root package.json bin.factory target does not exist: plugins/software-factory/bin/missing.ts",
        "root package.json dependencies do not match plugin package.json dependencies",
        "root package.json optionalDependencies do not match plugin package.json optionalDependencies",
        "skills/run-factory/SKILL.md is missing from the root mirror (copy of plugins/software-factory/skills/run-factory/SKILL.md)",
      ],
    );
  });

  it("reports every problem line at once", () => {
    const root = makeTree({
      "CHANGELOG.md": "# Changelog\n",
      "CHANGELOG.unreleased/leftover.md": "- L.\n",
    });

    expect(
      releaseCheckProblems(root, { tags: ["v2.0.0"], skipPack: true }),
    ).toEqual([
      "version 2.0.0 is not greater than existing tag v2.0.0",
      'CHANGELOG.md has no "## 2.0.0" section',
      'CHANGELOG.unreleased/ contains unreleased entry "leftover.md"',
    ]);
  });

  it("packs and smoke-tests the packed CLI with an injected packer", () => {
    const root = makeTree();
    const packedRoot = makeTmp("release-check-packed-");
    roots.push(packedRoot);
    writeTmpFile(
      packedRoot,
      "bin/factory.js",
      'console.log("software-factory help");\n',
    );
    let receivedPluginDir = "";
    const pack: PackFn = ({ pluginDir, outDir }) => {
      receivedPluginDir = pluginDir;
      expect(fs.existsSync(outDir)).toBe(true);
      const stamp = JSON.parse(
        fs.readFileSync(path.join(outDir, SCRATCH_OWNER_FILE), "utf8"),
      ) as { pid: number };
      expect(stamp.pid).toBe(process.pid);
      return {
        dir: packedRoot,
        tarball: path.join(outDir, "software-factory-2.0.0.tar.gz"),
        version: "2.0.0",
      };
    };

    expect(releaseCheckProblems(root, { tags: ["v1.9.0"], pack })).toEqual([]);
    expect(receivedPluginDir).toBe(
      path.join(root, "plugins", "software-factory"),
    );
  });

  it("reports a pack failure and a failing packed CLI", () => {
    const root = makeTree();
    const failingPack: PackFn = () => {
      throw new Error("bundle exploded");
    };

    expect(releaseCheckProblems(root, { tags: [], pack: failingPack })).toEqual(
      ["pack failed: bundle exploded"],
    );

    const brokenRoot = makeTmp("release-check-broken-");
    roots.push(brokenRoot);
    writeTmpFile(
      brokenRoot,
      "bin/factory.js",
      'console.error("boom");\nprocess.exit(3);\n',
    );
    const brokenPack: PackFn = ({ outDir }) => ({
      dir: brokenRoot,
      tarball: path.join(outDir, "software-factory-2.0.0.tar.gz"),
      version: "2.0.0",
    });

    expect(releaseCheckProblems(root, { tags: [], pack: brokenPack })).toEqual([
      "packed CLI --help failed: boom",
    ]);
  });
});

/** The lint gate on `pkg`, with `FACTORY_TREE_ROOT` as `tree` for this synchronous call. */
function lintGate(
  pkg: string,
  tree?: string,
): { code: number; output: string } {
  const prev = process.env.FACTORY_TREE_ROOT;
  if (tree === undefined) delete process.env.FACTORY_TREE_ROOT;
  else process.env.FACTORY_TREE_ROOT = tree;
  try {
    return runLintGate(pkg);
  } finally {
    if (prev === undefined) delete process.env.FACTORY_TREE_ROOT;
    else process.env.FACTORY_TREE_ROOT = prev;
  }
}

describe("root install in the lint gate", () => {
  it("reds on every drift of the tree under test, run in the package or on its export", () => {
    const repo = createTmpRepo();
    const files = {
      ...RELEASE_FILES,
      [MANIFEST_PATH]:
        '{"name": "software-factory", "version": "2.0.0", "skills": "./skills/"}\n',
      "plugins/software-factory/skills/run-factory/kernel.md": "# Kernel\n",
      "plugins/self-improve/prompts/README.md": "# Prompts\n",
      "skills/run-factory/kernel.md": "# Kernel\n",
    };
    for (const [rel, content] of Object.entries(files)) {
      repo.writeFile(rel, content);
    }
    const pkg = path.join(repo.dir, "plugins/software-factory");
    stubTools(pkg);
    expect(lintGate(pkg).code).toBe(0);

    repo.writeFile("skills/run-factory/SKILL.md", "stale\n");
    repo.writeFile("skills/run-factory/orphan.md", "orphan\n");
    removeFileSync(path.join(repo.dir, "skills/run-factory/kernel.md"));
    removeFileSync(path.join(repo.dir, "package.json"));
    // gates.sh runs the gate on a package copy and names the tree under test.
    const exported = makeTmp("release-check-export-");
    roots.push(exported);
    fs.cpSync(pkg, exported, { recursive: true });
    stubTools(exported);

    for (const result of [lintGate(pkg), lintGate(exported, repo.dir)]) {
      expect(result.code).toBe(1);
      for (const problem of [
        "missing root package.json",
        "skills/run-factory/SKILL.md differs from",
        "skills/run-factory/kernel.md is missing from the root mirror",
        "skills/run-factory/orphan.md has no plugins/software-factory/skills/run-factory/orphan.md source",
      ]) {
        expect(result.output).toContain(`root install lint: ${problem}`);
      }
    }

    removeTreeSync(path.join(repo.dir, "skills"));
    const bare = lintGate(pkg);
    expect(bare.code).toBe(1);
    expect(bare.output).toContain(
      "root install lint: skills/run-factory/SKILL.md is missing from the root mirror",
    );
  });

  it("leaves a tree without this package alone", () => {
    const repo = createTmpRepo();
    repo.writeFile(
      `pkg/${MANIFEST}`,
      '{"name": "fixture-plugin", "skills": "./skills/"}',
    );
    repo.writeFile(
      "pkg/skills/run/SKILL.md",
      "---\nname: run\ndescription: Run it.\n---\n",
    );
    const pkg = path.join(repo.dir, "pkg");
    stubTools(pkg);

    const result = lintGate(pkg);

    expect(result.output).not.toContain("root install lint");
    expect(result.code).toBe(0);
  });

  it("still checks the root mirror when the plugin package.json is missing", () => {
    const repo = createTmpRepo();
    const files = {
      ...RELEASE_FILES,
      [MANIFEST_PATH]:
        '{"name": "software-factory", "version": "2.0.0", "skills": "./skills/"}\n',
    };
    for (const [rel, content] of Object.entries(files)) {
      repo.writeFile(rel, content);
    }
    repo.writeFile("skills/run-factory/SKILL.md", "stale\n");
    removeFileSync(
      path.join(repo.dir, "plugins/software-factory/package.json"),
    );
    const pkg = path.join(repo.dir, "plugins/software-factory");
    stubTools(pkg);

    const result = lintGate(pkg, repo.dir);

    expect(result.code).toBe(1);
    expect(result.output).toContain(
      "root install lint: missing plugin package.json",
    );
    expect(result.output).toContain(
      "root install lint: skills/run-factory/SKILL.md differs from",
    );
  });

  it("names a missing root package.json even when the plugin manifest is missing", () => {
    const repo = createTmpRepo();
    const files = {
      ...RELEASE_FILES,
      [MANIFEST_PATH]:
        '{"name": "software-factory", "version": "2.0.0", "skills": "./skills/"}\n',
    };
    for (const [rel, content] of Object.entries(files)) {
      repo.writeFile(rel, content);
    }
    repo.writeFile("skills/run-factory/SKILL.md", "stale\n");
    removeFileSync(path.join(repo.dir, MANIFEST_PATH));
    removeFileSync(path.join(repo.dir, "package.json"));
    const pkg = path.join(repo.dir, "plugins/software-factory");
    stubTools(pkg);

    const result = lintGate(pkg, repo.dir);

    expect(result.code).toBe(1);
    expect(result.output).toContain(
      "root install lint: missing root package.json",
    );
  });
});
