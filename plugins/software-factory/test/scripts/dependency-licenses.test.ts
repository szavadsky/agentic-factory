import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import {
  dependencyLicenseProblems,
  updateLicenseInventory,
} from "../../scripts/dependency-licenses.js";
import {
  computeLockfileHash,
  INVENTORY_NAME,
  type LicenseInventory,
  type LicensePolicy,
  LOCKFILE_NAME,
  POLICY_REL,
  UPDATE_INVENTORY_COMMAND,
} from "../../scripts/dependency-licenses-core.js";
import { runLintGate } from "../../scripts/lint.js";
import { MANIFEST } from "../../scripts/plugin-manifest.js";
import { disposeTree, makeTmp } from "../helpers/tmp.js";
import { stubTools } from "./lint-helpers.js";

const DEFAULT_POLICY: LicensePolicy = {
  allowedLicenses: [
    "0BSD",
    "Apache-2.0",
    "BlueOak-1.0.0",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "CC-BY-3.0",
    "CC0-1.0",
    "EPL-2.0",
    "ISC",
    "LGPL-2.1-only",
    "LGPL-2.1-or-later",
    "MIT",
    "MPL-2.0",
    "Unlicense",
    "Zlib",
  ],
  exceptions: ["@fake-vendor/fake-sdk"],
};

type LockTuple = [string, string, Record<string, unknown>, string];

function makeLockfile(packages: Record<string, LockTuple>): string {
  return `${JSON.stringify({ lockfileVersion: 2, packages }, null, 2)}\n`;
}

function makeInventory(
  rawLock: string,
  entries: Record<
    string,
    { license: string; source?: "installed" | "registry" }
  >,
): LicenseInventory {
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
  return {
    lockfileHash: computeLockfileHash(rawLock),
    packages,
  };
}

describe("dependencyLicenseProblems", () => {
  let root: string;

  function writeFile(rel: string, content: string): void {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }

  function writePackageJson(name: string, version: string, license?: unknown) {
    const pkg: Record<string, unknown> = { name, version };
    if (license !== undefined) pkg.license = license;
    writeFile(
      path.join("node_modules", name, "package.json"),
      JSON.stringify(pkg),
    );
  }

  function seed(
    lockPackages: Record<string, LockTuple>,
    inventoryEntries: Record<
      string,
      { license: string; source?: "installed" | "registry" }
    >,
    policy: LicensePolicy = DEFAULT_POLICY,
  ): string {
    const rawLock = makeLockfile(lockPackages);
    writeFile(LOCKFILE_NAME, rawLock);
    writeFile(POLICY_REL, YAML.stringify(policy));
    writeFile(
      INVENTORY_NAME,
      JSON.stringify(makeInventory(rawLock, inventoryEntries), null, 2),
    );
    return rawLock;
  }

  beforeEach(() => {
    root = makeTmp("dependency-licenses-");
  });

  afterEach(() => {
    disposeTree(root);
  });

  it("returns no problems for a tree without lockfile, policy or inventory", () => {
    writeFile("src/index.ts", "export const x = 1;\n");
    expect(dependencyLicenseProblems(root)).toEqual([]);
  });

  it("accepts permissive, weak-copyleft, dual, combined and WITH expressions", () => {
    seed(
      {
        "pkg-mit": ["pkg-mit@1.0.0", "", {}, ""],
        "pkg-dual": ["pkg-dual@1.0.0", "", {}, ""],
        "pkg-and": ["pkg-and@1.0.0", "", {}, ""],
        "pkg-weak": ["pkg-weak@1.0.0", "", {}, ""],
        "pkg-plus": ["pkg-plus@1.0.0", "", {}, ""],
        "pkg-with": ["pkg-with@1.0.0", "", {}, ""],
      },
      {
        "pkg-mit@1.0.0": { license: "MIT" },
        "pkg-dual@1.0.0": { license: "(MIT OR GPL-3.0-or-later)" },
        "pkg-and@1.0.0": { license: "(MIT AND Zlib)" },
        "pkg-weak@1.0.0": { license: "EPL-2.0" },
        "pkg-plus@1.0.0": { license: "LGPL-2.1+" },
        "pkg-with@1.0.0": { license: "Apache-2.0 WITH LLVM-exception" },
      },
    );
    expect(dependencyLicenseProblems(root)).toEqual([]);
  });

  it("fails forbidden, combined-forbidden, missing and non-SPDX licenses by name", () => {
    seed(
      {
        "pkg-gpl": ["pkg-gpl@1.0.0", "", {}, ""],
        "pkg-and-gpl": ["pkg-and-gpl@1.0.0", "", {}, ""],
        "pkg-missing": ["pkg-missing@1.0.0", "", {}, ""],
        "pkg-non-spdx": ["pkg-non-spdx@1.0.0", "", {}, ""],
        "pkg-gpl-plus": ["pkg-gpl-plus@1.0.0", "", {}, ""],
      },
      {
        "pkg-gpl@1.0.0": { license: "GPL-3.0-only" },
        "pkg-and-gpl@1.0.0": { license: "(MIT AND GPL-3.0-only)" },
        "pkg-missing@1.0.0": { license: "" },
        "pkg-non-spdx@1.0.0": { license: "SEE LICENSE IN README.md" },
        "pkg-gpl-plus@1.0.0": { license: "GPL-3.0+" },
      },
    );
    const problems = dependencyLicenseProblems(root).join("\n");
    expect(problems).toContain("pkg-gpl@1.0.0");
    expect(problems).toContain("GPL-3.0-only");
    expect(problems).toContain("pkg-and-gpl@1.0.0");
    expect(problems).toContain("pkg-missing@1.0.0");
    expect(problems).toContain("pkg-non-spdx@1.0.0");
    expect(problems).toContain("pkg-gpl-plus@1.0.0");
  });

  it("allows the named exception and its pinned platform packages, not unrelated packages", () => {
    seed(
      {
        "@fake-vendor/fake-sdk": [
          "@fake-vendor/fake-sdk@1.0.0",
          "",
          {
            optionalDependencies: {
              "@fake-vendor/fake-sdk-linux-x64": "1.0.0",
              "@fake-vendor/fake-sdk-darwin-arm64": "1.0.0",
            },
          },
          "",
        ],
        "@fake-vendor/fake-sdk-linux-x64": [
          "@fake-vendor/fake-sdk-linux-x64@1.0.0",
          "",
          { os: "linux", cpu: "x64" },
          "",
        ],
        "@fake-vendor/fake-sdk-darwin-arm64": [
          "@fake-vendor/fake-sdk-darwin-arm64@1.0.0",
          "",
          { os: "darwin", cpu: "arm64" },
          "",
        ],
        "@fake-vendor/other-sdk": ["@fake-vendor/other-sdk@1.0.0", "", {}, ""],
        "wrong-ver/@fake-vendor/fake-sdk-linux-x64": [
          "@fake-vendor/fake-sdk-linux-x64@2.0.0",
          "",
          { os: "linux", cpu: "x64" },
          "",
        ],
      },
      {
        "@fake-vendor/fake-sdk@1.0.0": {
          license: "SEE LICENSE IN README.md",
        },
        "@fake-vendor/fake-sdk-linux-x64@1.0.0": {
          license: "SEE LICENSE IN LICENSE.md",
        },
        "@fake-vendor/fake-sdk-darwin-arm64@1.0.0": {
          license: "SEE LICENSE IN LICENSE.md",
          source: "registry",
        },
        "@fake-vendor/other-sdk@1.0.0": {
          license: "SEE LICENSE IN README.md",
        },
        "@fake-vendor/fake-sdk-linux-x64@2.0.0": {
          license: "SEE LICENSE IN LICENSE.md",
        },
      },
    );
    const problems = dependencyLicenseProblems(root);
    expect(problems).toHaveLength(2);
    expect(problems.join("\n")).toContain("@fake-vendor/other-sdk@1.0.0");
    expect(problems.join("\n")).toContain(
      "@fake-vendor/fake-sdk-linux-x64@2.0.0",
    );
    expect(problems.join("\n")).not.toContain("@fake-vendor/fake-sdk@1.0.0");
    expect(problems.join("\n")).not.toContain(
      "@fake-vendor/fake-sdk-linux-x64@1.0.0",
    );
    expect(problems.join("\n")).not.toContain(
      "@fake-vendor/fake-sdk-darwin-arm64@1.0.0",
    );
  });

  it("inherits the exception for a libc-only platform package of the excepted package", () => {
    seed(
      {
        "@fake-vendor/fake-sdk": [
          "@fake-vendor/fake-sdk@1.0.0",
          "",
          {
            optionalDependencies: {
              "@fake-vendor/fake-sdk-linux-x64": "1.0.0",
            },
          },
          "",
        ],
        "@fake-vendor/fake-sdk-linux-x64": [
          "@fake-vendor/fake-sdk-linux-x64@1.0.0",
          "",
          { libc: "glibc" },
          "",
        ],
      },
      {
        "@fake-vendor/fake-sdk@1.0.0": {
          license: "SEE LICENSE IN README.md",
        },
        "@fake-vendor/fake-sdk-linux-x64@1.0.0": {
          license: "SEE LICENSE IN LICENSE.md",
          source: "registry",
        },
      },
    );
    expect(dependencyLicenseProblems(root)).toEqual([]);
  });

  it("fails with the update command when bun.lock changes without a new inventory", () => {
    seed(
      { "pkg-a": ["pkg-a@1.0.0", "", {}, ""] },
      { "pkg-a@1.0.0": { license: "MIT" } },
    );
    expect(dependencyLicenseProblems(root)).toEqual([]);

    // Added package
    writeFile(
      LOCKFILE_NAME,
      makeLockfile({
        "pkg-a": ["pkg-a@1.0.0", "", {}, ""],
        "pkg-b": ["pkg-b@2.0.0", "", {}, ""],
      }),
    );
    const added = dependencyLicenseProblems(root).join("\n");
    expect(added).toContain("pkg-b@2.0.0");
    expect(added).toContain(UPDATE_INVENTORY_COMMAND);

    // Removed package (stale inventory entry)
    writeFile(LOCKFILE_NAME, makeLockfile({}));
    const removed = dependencyLicenseProblems(root).join("\n");
    expect(removed).toContain("pkg-a@1.0.0");
    expect(removed).toContain(UPDATE_INVENTORY_COMMAND);

    // Same package specs, changed lockfile text (hash mismatch)
    writeFile(
      LOCKFILE_NAME,
      `${makeLockfile({ "pkg-a": ["pkg-a@1.0.0", "", {}, ""] })}\n`,
    );
    const changedHash = dependencyLicenseProblems(root).join("\n");
    expect(changedHash).toContain(LOCKFILE_NAME);
    expect(changedHash).toContain(UPDATE_INVENTORY_COMMAND);
  });

  it("fails loudly when inventory or policy is missing beside a lockfile", () => {
    writeFile(
      LOCKFILE_NAME,
      makeLockfile({ "pkg-a": ["pkg-a@1.0.0", "", {}, ""] }),
    );
    const problems = dependencyLicenseProblems(root).join("\n");
    expect(problems).toContain(POLICY_REL);
    expect(problems).toContain(INVENTORY_NAME);
    expect(problems).toContain(UPDATE_INVENTORY_COMMAND);
  });

  it("fails when an installed package license differs from the inventory", () => {
    seed(
      { "pkg-a": ["pkg-a@1.0.0", "", {}, ""] },
      { "pkg-a@1.0.0": { license: "MIT" } },
    );
    writePackageJson("pkg-a", "1.0.0", "GPL-3.0-only");
    const problems = dependencyLicenseProblems(root).join("\n");
    expect(problems).toContain("pkg-a@1.0.0");
    expect(problems).toContain("GPL-3.0-only");
    expect(problems).toContain(UPDATE_INVENTORY_COMMAND);
  });

  it("updates the inventory from node_modules and only fetches missing packages", async () => {
    writeFile(
      LOCKFILE_NAME,
      makeLockfile({
        "pkg-local": ["pkg-local@1.0.0", "", {}, ""],
        "pkg-remote": ["pkg-remote@2.0.0", "", { os: "darwin" }, ""],
      }),
    );
    writeFile(POLICY_REL, YAML.stringify(DEFAULT_POLICY));
    writePackageJson("pkg-local", "1.0.0", "MIT");

    const fetched: string[] = [];
    const inventory = await updateLicenseInventory(root, {
      fetchLicense: async (name, version) => {
        fetched.push(`${name}@${version}`);
        return "Apache-2.0";
      },
    });
    expect(fetched).toEqual(["pkg-remote@2.0.0"]);
    expect(inventory.packages["pkg-local@1.0.0"]?.source).toBe("installed");
    expect(inventory.packages["pkg-remote@2.0.0"]?.source).toBe("registry");
    expect(dependencyLicenseProblems(root)).toEqual([]);
  });

  it("reads legacy object and array license fields from installed packages", async () => {
    writeFile(
      LOCKFILE_NAME,
      makeLockfile({
        "pkg-obj": ["pkg-obj@1.0.0", "", {}, ""],
        "pkg-arr": ["pkg-arr@1.0.0", "", {}, ""],
      }),
    );
    writeFile(POLICY_REL, YAML.stringify(DEFAULT_POLICY));
    writePackageJson("pkg-obj", "1.0.0", {
      type: "MIT",
      url: "https://example.invalid/license",
    });
    writePackageJson("pkg-arr", "1.0.0", [{ type: "MIT" }, "Apache-2.0"]);

    const inventory = await updateLicenseInventory(root, {
      fetchLicense: async () => {
        throw new Error("installed packages must not be fetched");
      },
    });
    expect(inventory.packages["pkg-obj@1.0.0"]?.license).toBe("MIT");
    expect(inventory.packages["pkg-arr@1.0.0"]?.license).toBe(
      "(MIT) AND (Apache-2.0)",
    );
    expect(dependencyLicenseProblems(root)).toEqual([]);
  });

  it("does not write an inventory when a registry lookup fails", async () => {
    writeFile(
      LOCKFILE_NAME,
      makeLockfile({
        "pkg-remote": ["pkg-remote@2.0.0", "", { os: "win32" }, ""],
      }),
    );
    await expect(
      updateLicenseInventory(root, {
        fetchLicense: async () => {
          throw new Error("registry down");
        },
      }),
    ).rejects.toThrow("registry down");
    expect(fs.existsSync(path.join(root, INVENTORY_NAME))).toBe(false);
  });

  it("fails runLintGate by name for a forbidden package license", () => {
    writeFile(
      MANIFEST,
      JSON.stringify({ name: "fixture-plugin", skills: "./skills/" }),
    );
    writeFile(
      "skills/run/SKILL.md",
      "---\nname: run\ndescription: Run it.\n---\n",
    );
    stubTools(root);
    seed(
      { "evil-pkg": ["evil-pkg@1.2.3", "", {}, ""] },
      { "evil-pkg@1.2.3": { license: "SSPL-1.0" } },
    );

    const result = runLintGate(root);
    expect(result.code).toBe(1);
    expect(result.output).toContain("evil-pkg@1.2.3");
    expect(result.output).toContain("SSPL-1.0");
  });
});
