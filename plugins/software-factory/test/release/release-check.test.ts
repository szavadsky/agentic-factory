import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type PackFn,
  releaseCheckProblems,
} from "../../scripts/release-check.js";
import { MANIFEST } from "../../scripts/plugin-manifest.js";
import { SCRATCH_OWNER_FILE } from "../../src/core/scratch-owner.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";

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

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function makeTree(overrides: Record<string, string> = {}): string {
  const root = makeTmp("release-check-test-");
  roots.push(root);
  const files: Record<string, string> = {
    [MANIFEST_PATH]: MANIFEST_TEXT,
    "CHANGELOG.md": REQUIRED_CHANGELOG,
    "CHANGELOG.unreleased/.gitkeep": "",
    ...overrides,
  };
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
      "package.json": JSON.stringify(
        {
          name: "software-factory",
          version: "2.0.0",
          omp: {},
          bin: { factory: "./plugins/software-factory/bin/factory.ts" },
          dependencies: { zod: "^4.6.7" },
          optionalDependencies: {},
        },
        null,
        2,
      ),
      "plugins/software-factory/package.json": JSON.stringify(
        {
          dependencies: { zod: "^4.6.7" },
          optionalDependencies: {},
        },
        null,
        2,
      ),
      "plugins/software-factory/bin/factory.ts": "export {};\n",
      "plugins/software-factory/skills/run-factory/SKILL.md": "skill\n",
      "skills/run-factory/SKILL.md": "skill\n",
    });

    expect(
      releaseCheckProblems(root, { tags: ["v2.0.0"], syncOnly: true }),
    ).toEqual([]);
  });

  it("reports a missing root skills mirror when syncOnly is set", () => {
    const root = makeTree({
      "package.json": JSON.stringify(
        {
          name: "software-factory",
          version: "2.0.0",
          omp: {},
          bin: { factory: "./plugins/software-factory/bin/factory.ts" },
          dependencies: { zod: "^4.6.7" },
          optionalDependencies: {},
        },
        null,
        2,
      ),
      "plugins/software-factory/package.json": JSON.stringify(
        {
          dependencies: { zod: "^4.6.7" },
          optionalDependencies: {},
        },
        null,
        2,
      ),
      "plugins/software-factory/bin/factory.ts": "export {};\n",
      "plugins/software-factory/skills/run-factory/SKILL.md": "skill\n",
    });

    expect(releaseCheckProblems(root, { syncOnly: true })).toEqual([
      "skills/run-factory/SKILL.md is missing from the root mirror (copy of plugins/software-factory/skills/run-factory/SKILL.md)",
    ]);
  });

  it("checks the root package mirror for one-line installs", () => {
    const root = makeTree({
      "package.json": JSON.stringify(
        {
          name: "software-factory",
          version: "2.0.0",
          omp: {},
          bin: { factory: "./plugins/software-factory/bin/factory.ts" },
          dependencies: { zod: "^4.6.7" },
          optionalDependencies: {},
        },
        null,
        2,
      ),
      "plugins/software-factory/package.json": JSON.stringify(
        {
          dependencies: { zod: "^4.6.7" },
          optionalDependencies: {},
        },
        null,
        2,
      ),
      "plugins/software-factory/bin/factory.ts": "export {};\n",
      "plugins/software-factory/skills/run-factory/SKILL.md": "skill\n",
      "skills/run-factory/SKILL.md": "skill\n",
    });

    expect(releaseCheckProblems(root, { tags: [], skipPack: true })).toEqual(
      [],
    );

    const drifted = makeTree({
      "package.json": JSON.stringify(
        {
          name: "software-factory",
          version: "1.9.0",
          bin: { factory: "./plugins/software-factory/bin/missing.ts" },
          dependencies: { zod: "^3.0.0" },
          optionalDependencies: {},
        },
        null,
        2,
      ),
      "plugins/software-factory/package.json": JSON.stringify(
        {
          dependencies: { zod: "^4.6.7" },
          optionalDependencies: { yaml: "^2.9.1" },
        },
        null,
        2,
      ),
      "plugins/software-factory/bin/factory.ts": "export {};\n",
      "plugins/software-factory/skills/run-factory/SKILL.md": "skill\n",
    });

    expect(releaseCheckProblems(drifted, { tags: [], skipPack: true })).toEqual(
      [
        "root package.json version 1.9.0 does not match plugin manifest version 2.0.0",
        'root package.json "omp" is missing or not an object',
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
