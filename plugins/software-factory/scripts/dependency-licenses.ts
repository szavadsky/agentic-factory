#!/usr/bin/env bun
/**
 * Dependency license inventory and offline lint gate.
 *
 * Checks every package resolved in `bun.lock` against the SPDX allowlist and
 * single-package exceptions in `config/dependency-licenses.yaml`, using the
 * committed `dependency-licenses.json` inventory so lint runs offline.
 * Installed packages in `node_modules` are cross-checked against the inventory
 * so a stale or altered license cannot slip past lint.
 *
 * Usage:
 *   bun scripts/dependency-licenses.ts           # verify offline (exit 1 on problem)
 *   bun scripts/dependency-licenses.ts --update  # rebuild inventory (registry for other platforms)
 */
import fs from "node:fs";
import path from "node:path";
import { isPlainObject } from "../src/kernel/store/record-commit.js";
import {
  checkLicenseProblems,
  checkSyncProblems,
  computeLockfileHash,
  INVENTORY_NAME,
  LINT_PREFIX,
  type LicenseInventory,
  type LicenseInventoryEntry,
  type LicensePolicy,
  LOCKFILE_NAME,
  type LockfileEntry,
  loadInventory,
  loadLicensePolicy,
  POLICY_REL,
  parseLockfile,
  UPDATE_INVENTORY_COMMAND,
} from "./dependency-licenses-core.js";

const REGISTRY_CONCURRENCY = 16;

export interface UpdateInventoryOptions {
  /** Fetches a package's license string from the npm registry; injectable in tests. */
  fetchLicense?: (name: string, version: string) => Promise<string>;
}

function licenseTypeOf(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  if (
    isPlainObject(value) &&
    typeof value.type === "string" &&
    value.type.trim() !== ""
  ) {
    return value.type.trim();
  }
  return undefined;
}

function readPackageLicenseField(pkgJson: unknown): string {
  if (!isPlainObject(pkgJson)) return "";
  const license = pkgJson.license;
  const single = licenseTypeOf(license);
  if (single !== undefined) return single;
  if (Array.isArray(license)) {
    const types = license.map(licenseTypeOf);
    if (types.length > 0 && types.every((type) => type !== undefined)) {
      return types.map((type) => `(${type})`).join(" AND ");
    }
  }
  return "";
}

function isDirectoryEntry(entry: fs.Dirent, full: string): boolean {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return fs.statSync(full).isDirectory();
  } catch {
    return false;
  }
}

function recordPackageLicense(
  pkgDir: string,
  licenses: Map<string, string>,
): void {
  const pkgPath = path.join(pkgDir, "package.json");
  if (!fs.existsSync(pkgPath)) return;
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as unknown;
  if (
    !isPlainObject(pkg) ||
    typeof pkg.name !== "string" ||
    typeof pkg.version !== "string"
  ) {
    return;
  }
  licenses.set(`${pkg.name}@${pkg.version}`, readPackageLicenseField(pkg));
}

function resolveRealDir(dir: string): string | undefined {
  if (!fs.existsSync(dir)) return undefined;
  try {
    return fs.realpathSync(dir);
  } catch {
    return undefined;
  }
}

/** Reads `name@version -> license` for every package installed in `node_modules`. */
function scanInstalledLicenses(nodeModulesDir: string): Map<string, string> {
  const licenses = new Map<string, string>();
  const visitedDirs = new Set<string>();

  function walk(dir: string): void {
    const real = resolveRealDir(dir);
    if (real === undefined || visitedDirs.has(real)) return;
    visitedDirs.add(real);

    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (!isDirectoryEntry(entry, full)) continue;
      if (entry.name.startsWith("@")) {
        walk(full);
        continue;
      }
      recordPackageLicense(full, licenses);
      walk(path.join(full, "node_modules"));
    }
  }

  walk(nodeModulesDir);
  return licenses;
}

/**
 * Offline dependency license check for `root`.
 * Returns `[]` on fixtures that contain none of `bun.lock`, the policy file,
 * or the inventory file; fails loudly if `bun.lock` exists without them.
 */
export function dependencyLicenseProblems(root: string): string[] {
  const lockFile = path.join(root, LOCKFILE_NAME);
  const policyFile = path.join(root, POLICY_REL);
  const inventoryFile = path.join(root, INVENTORY_NAME);
  const hasLock = fs.existsSync(lockFile);
  const hasPolicy = fs.existsSync(policyFile);
  const hasInventory = fs.existsSync(inventoryFile);
  if (!hasLock && !hasPolicy && !hasInventory) return [];

  const problems: string[] = [];
  if (!hasLock) {
    return [`${LINT_PREFIX} missing ${LOCKFILE_NAME}`];
  }
  if (!hasPolicy) {
    problems.push(`${LINT_PREFIX} missing ${POLICY_REL}`);
  }
  if (!hasInventory) {
    problems.push(
      `${LINT_PREFIX} missing ${INVENTORY_NAME}; run \`${UPDATE_INVENTORY_COMMAND}\``,
    );
  }
  if (problems.length > 0) return problems;

  let rawLock: string;
  let lockEntries: Map<string, LockfileEntry>;
  let policy: LicensePolicy;
  let inventory: LicenseInventory;
  try {
    rawLock = fs.readFileSync(lockFile, "utf8");
    lockEntries = parseLockfile(rawLock);
    policy = loadLicensePolicy(policyFile);
    inventory = loadInventory(inventoryFile);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return [`${LINT_PREFIX} ${detail}`];
  }

  const installed = scanInstalledLicenses(path.join(root, "node_modules"));
  return [
    ...checkSyncProblems(rawLock, lockEntries, inventory),
    ...checkLicenseProblems(lockEntries, inventory, installed, policy),
  ];
}

async function fetchRegistryLicense(
  name: string,
  version: string,
): Promise<string> {
  const encodedName = name.replace("/", "%2f");
  const url = `https://registry.npmjs.org/${encodedName}/${encodeURIComponent(version)}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(
      `registry lookup failed for ${name}@${version}: HTTP ${res.status}`,
    );
  }
  const data = (await res.json()) as unknown;
  return readPackageLicenseField(data);
}

/**
 * Rebuilds `dependency-licenses.json` for `root` from `bun.lock`: reads
 * installed packages from `node_modules` and fetches missing (other-platform)
 * packages from the registry. Writes nothing if any lookup fails.
 */
export async function updateLicenseInventory(
  root: string,
  options: UpdateInventoryOptions = {},
): Promise<LicenseInventory> {
  const lockFile = path.join(root, LOCKFILE_NAME);
  const rawLock = fs.readFileSync(lockFile, "utf8");
  const lockEntries = parseLockfile(rawLock);
  const installed = scanInstalledLicenses(path.join(root, "node_modules"));
  const fetchLicense = options.fetchLicense ?? fetchRegistryLicense;

  const sortedSpecs = [...lockEntries.keys()].sort();
  const missing: LockfileEntry[] = [];
  const collected = new Map<string, LicenseInventoryEntry>();

  for (const spec of sortedSpecs) {
    const entry = lockEntries.get(spec)!;
    const local = installed.get(spec);
    if (local !== undefined) {
      collected.set(spec, {
        name: entry.name,
        version: entry.version,
        license: local,
        source: "installed",
      });
    } else {
      missing.push(entry);
    }
  }

  for (let i = 0; i < missing.length; i += REGISTRY_CONCURRENCY) {
    const batch = missing.slice(i, i + REGISTRY_CONCURRENCY);
    const fetched = await Promise.all(
      batch.map(async (entry) => ({
        entry,
        license: await fetchLicense(entry.name, entry.version),
      })),
    );
    for (const { entry, license } of fetched) {
      collected.set(entry.spec, {
        name: entry.name,
        version: entry.version,
        license,
        source: "registry",
      });
    }
  }

  const packages: Record<string, LicenseInventoryEntry> = {};
  for (const spec of sortedSpecs) {
    packages[spec] = collected.get(spec)!;
  }

  const inventory: LicenseInventory = {
    lockfileHash: computeLockfileHash(rawLock),
    packages,
  };
  fs.writeFileSync(
    path.join(root, INVENTORY_NAME),
    `${JSON.stringify(inventory, null, 2)}\n`,
  );
  return inventory;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const update = args.includes("--update");
  const positional = args.filter((arg) => arg !== "--update");
  const root = path.resolve(positional[0] ?? path.join(import.meta.dir, ".."));
  if (update) {
    try {
      const inventory = await updateLicenseInventory(root);
      const count = Object.keys(inventory.packages).length;
      console.log(
        `dependency licenses: wrote ${INVENTORY_NAME} (${count} packages)`,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`${LINT_PREFIX} failed to update inventory: ${detail}`);
      process.exit(1);
    }
    const problems = dependencyLicenseProblems(root);
    for (const problem of problems) console.error(problem);
    process.exit(problems.length > 0 ? 1 : 0);
  }
  const problems = dependencyLicenseProblems(root);
  for (const problem of problems) console.error(problem);
  process.exit(problems.length > 0 ? 1 : 0);
}
