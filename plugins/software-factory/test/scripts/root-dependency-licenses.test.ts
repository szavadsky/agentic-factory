import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { rootDependencyLicenseProblems } from "../../scripts/dependency-licenses.js";
import {
  computeLockfileHash,
  INVENTORY_NAME,
  type LicenseInventory,
  type LicensePolicy,
  LOCKFILE_NAME,
  ROOT_POLICY_REL,
  ROOT_UPDATE_INVENTORY_COMMAND,
} from "../../scripts/dependency-licenses-core.js";
import { runLintGate } from "../../scripts/lint.js";
import { ROOT_PRODUCT_KEY } from "../../scripts/release-check.js";
import { MANIFEST } from "../../scripts/plugin-manifest.js";
import { disposeTree, makeTmp } from "../helpers/tmp.js";
import { stubTools } from "./lint-helpers.js";

const SCRIPT = path.join(
  import.meta.dir,
  "../../scripts/dependency-licenses.ts",
);
const POLICY: LicensePolicy = {
  allowedLicenses: ["Apache-2.0", "MIT"],
  exceptions: [],
};
const ROOT_PACKAGE = {
  name: "fixture-root",
  version: "2.0.0",
  [ROOT_PRODUCT_KEY]: {},
  bin: { factory: "./plugins/software-factory/bin/factory.ts" },
  dependencies: {},
  optionalDependencies: {},
};

type LockTuple = [string, string, Record<string, unknown>, string];

interface InventorySeed {
  license: string;
  source?: "installed" | "registry";
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) disposeTree(root);
});

function tmp(prefix: string): string {
  const root = makeTmp(prefix);
  roots.push(root);
  return root;
}

function writeFile(root: string, rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function writePolicy(root: string, rel: string): void {
  writeFile(root, rel, YAML.stringify(POLICY));
}

function makeLockfile(packages: Record<string, LockTuple>): string {
  return `${JSON.stringify({ lockfileVersion: 2, packages }, null, 2)}\n`;
}

function seedLicenseTree(
  root: string,
  lockPackages: Record<string, LockTuple>,
  entries: Record<string, InventorySeed>,
): string {
  const rawLock = makeLockfile(lockPackages);
  const packages: LicenseInventory["packages"] = {};
  for (const [spec, meta] of Object.entries(entries)) {
    const at = spec.lastIndexOf("@");
    packages[spec] = {
      name: spec.slice(0, at),
      version: spec.slice(at + 1),
      license: meta.license,
      source: meta.source ?? "installed",
    };
  }
  writeFile(root, LOCKFILE_NAME, rawLock);
  writeFile(
    root,
    INVENTORY_NAME,
    JSON.stringify(
      { lockfileHash: computeLockfileHash(rawLock), packages },
      null,
      2,
    ),
  );
  return rawLock;
}

function writeInstalledPackage(
  root: string,
  name: string,
  version: string,
  license: string,
): void {
  writeFile(
    root,
    path.join("node_modules", name, "package.json"),
    JSON.stringify({ name, version, license }),
  );
}

function makeLintRepo(): { tree: string; pluginDir: string } {
  const tree = tmp("root-license-repo-");
  const pluginDir = path.join(tree, "plugins", "software-factory");
  const files: Record<string, string> = {
    "package.json": JSON.stringify(ROOT_PACKAGE),
    "README.md": "# Root\n",
    "docs/pitch.md": "# Pitch\n",
    "docs/actors.svg": "<svg/>\n",
    "plugins/software-factory/package.json": JSON.stringify({
      dependencies: {},
      optionalDependencies: {},
    }),
    "plugins/software-factory/bin/factory.ts": "export {};\n",
    [path.join("plugins/software-factory", MANIFEST)]: JSON.stringify({
      name: "fixture-plugin",
      version: "2.0.0",
      skills: "./skills/",
    }),
    "plugins/software-factory/skills/run/SKILL.md":
      "---\nname: run\ndescription: Run it.\n---\n",
    "plugins/self-improve/prompts/README.md": "# Prompts\n",
  };
  for (const [rel, content] of Object.entries(files)) {
    writeFile(tree, rel, content);
  }
  writePolicy(tree, ROOT_POLICY_REL);
  stubTools(pluginDir);
  seedLicenseTree(
    pluginDir,
    { "pkg-plugin": ["pkg-plugin@1.0.0", "", {}, ""] },
    { "pkg-plugin@1.0.0": { license: "MIT" } },
  );
  seedLicenseTree(
    tree,
    { "pkg-root": ["pkg-root@1.0.0", "", {}, ""] },
    { "pkg-root@1.0.0": { license: "MIT" } },
  );
  return { tree, pluginDir };
}

function lintInTree(
  packageRoot: string,
  tree: string | undefined,
): { code: number; output: string } {
  const prev = process.env.FACTORY_TREE_ROOT;
  if (tree === undefined) delete process.env.FACTORY_TREE_ROOT;
  else process.env.FACTORY_TREE_ROOT = tree;
  try {
    return runLintGate(packageRoot);
  } finally {
    if (prev === undefined) delete process.env.FACTORY_TREE_ROOT;
    else process.env.FACTORY_TREE_ROOT = prev;
  }
}

describe("root dependency license coverage", () => {
  it("fails a forbidden root-only package by name", () => {
    const tree = tmp("root-license-forbidden-");
    writePolicy(tree, ROOT_POLICY_REL);
    seedLicenseTree(
      tree,
      { "root-evil": ["root-evil@1.0.0", "", {}, ""] },
      { "root-evil@1.0.0": { license: "SSPL-1.0" } },
    );

    const problems = rootDependencyLicenseProblems(tree).join("\n");
    expect(problems).toContain("root dependency license lint:");
    expect(problems).toContain("root-evil@1.0.0");
    expect(problems).toContain("SSPL-1.0");
  });

  it("fails a root lockfile changed without its inventory and names the update command", () => {
    const tree = tmp("root-license-stale-");
    writePolicy(tree, ROOT_POLICY_REL);
    seedLicenseTree(
      tree,
      { "pkg-root": ["pkg-root@1.0.0", "", {}, ""] },
      { "pkg-root@1.0.0": { license: "MIT" } },
    );
    expect(rootDependencyLicenseProblems(tree)).toEqual([]);

    const rawLock = makeLockfile({
      "pkg-root": ["pkg-root@1.0.0", "", {}, ""],
    });
    writeFile(tree, LOCKFILE_NAME, `${rawLock}\n`);
    const changed = rootDependencyLicenseProblems(tree).join("\n");
    expect(changed).toContain(
      `${LOCKFILE_NAME} changed since ${INVENTORY_NAME} was generated`,
    );
    expect(changed).toContain(ROOT_UPDATE_INVENTORY_COMMAND);

    writeFile(
      tree,
      LOCKFILE_NAME,
      makeLockfile({
        "pkg-root": ["pkg-root@1.0.0", "", {}, ""],
        "pkg-new": ["pkg-new@2.0.0", "", {}, ""],
      }),
    );
    const added = rootDependencyLicenseProblems(tree).join("\n");
    expect(added).toContain("pkg-new@2.0.0 is missing from");
    expect(added).toContain(ROOT_UPDATE_INVENTORY_COMMAND);
  });

  it("fails when an installed root package license differs from the inventory", () => {
    const tree = tmp("root-license-installed-");
    writePolicy(tree, ROOT_POLICY_REL);
    seedLicenseTree(
      tree,
      { "pkg-root": ["pkg-root@1.0.0", "", {}, ""] },
      { "pkg-root@1.0.0": { license: "MIT" } },
    );
    writeInstalledPackage(tree, "pkg-root", "1.0.0", "GPL-3.0-only");

    const problems = rootDependencyLicenseProblems(tree).join("\n");
    expect(problems).toContain("pkg-root@1.0.0");
    expect(problems).toContain('installed license "GPL-3.0-only"');
    expect(problems).toContain(ROOT_UPDATE_INVENTORY_COMMAND);
  });

  it("reds the repository lint gate on a root-only forbidden package", () => {
    const { tree, pluginDir } = makeLintRepo();
    expect(lintInTree(pluginDir, tree)).toMatchObject({ code: 0 });

    seedLicenseTree(
      tree,
      { "root-evil": ["root-evil@1.0.0", "", {}, ""] },
      { "root-evil@1.0.0": { license: "SSPL-1.0" } },
    );
    const result = lintInTree(pluginDir, tree);
    expect(result.code).toBe(1);
    expect(result.output).toContain("root dependency license lint:");
    expect(result.output).toContain("root-evil@1.0.0");
    expect(result.output).toContain("SSPL-1.0");
  });

  it("reds the repository lint gate when the root lockfile changes without its inventory", () => {
    const { tree, pluginDir } = makeLintRepo();
    const rawLock = makeLockfile({
      "pkg-root": ["pkg-root@1.0.0", "", {}, ""],
    });
    writeFile(tree, LOCKFILE_NAME, `${rawLock}\n`);

    const result = lintInTree(pluginDir, tree);
    expect(result.code).toBe(1);
    expect(result.output).toContain(
      `root dependency license lint: ${LOCKFILE_NAME} changed since ${INVENTORY_NAME} was generated`,
    );
    expect(result.output).toContain(ROOT_UPDATE_INVENTORY_COMMAND);
  });

  it("lints a bare package export alone without a root lockfile", () => {
    const { tree, pluginDir } = makeLintRepo();
    const parent = tmp("root-license-export-");
    const exported = path.join(parent, "package");
    fs.cpSync(pluginDir, exported, { recursive: true });

    const alone = lintInTree(exported, undefined);
    expect(alone.code).toBe(0);
    expect(alone.output).not.toContain("root dependency license lint:");

    seedLicenseTree(
      tree,
      { "root-evil": ["root-evil@1.0.0", "", {}, ""] },
      { "root-evil@1.0.0": { license: "SSPL-1.0" } },
    );
    expect(lintInTree(pluginDir, tree).code).toBe(1);
    expect(lintInTree(exported, undefined).code).toBe(0);
  });

  it("updates the root inventory with the CLI from the package directory", () => {
    const tree = tmp("root-license-cli-");
    const pluginDir = path.join(tree, "plugins", "software-factory");
    writePolicy(tree, ROOT_POLICY_REL);
    writeFile(
      tree,
      LOCKFILE_NAME,
      makeLockfile({ "pkg-local": ["pkg-local@1.0.0", "", {}, ""] }),
    );
    writeInstalledPackage(tree, "pkg-local", "1.0.0", "MIT");

    const run = spawnSync(process.execPath, [SCRIPT, "--update", "../.."], {
      cwd: pluginDir,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("wrote dependency-licenses.json (1 packages)");
    expect(rootDependencyLicenseProblems(tree)).toEqual([]);
  });
});
