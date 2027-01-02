/**
 * Pure policy, lockfile, inventory, and SPDX evaluation helpers for
 * `scripts/dependency-licenses.ts`.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import parseSpdx, { type SpdxAstNode } from "spdx-expression-parse";
import YAML from "yaml";
import { isJsonObject } from "../src/core/json.js";

export const LOCKFILE_NAME = "bun.lock";
export const POLICY_REL = path.join("config", "dependency-licenses.yaml");
export const INVENTORY_NAME = "dependency-licenses.json";
export const UPDATE_INVENTORY_COMMAND =
  "bun scripts/dependency-licenses.ts --update";
export const LINT_PREFIX = "dependency license lint:";
export const ROOT_LINT_PREFIX = "root dependency license lint:";
export const ROOT_POLICY_REL = path.join(
  "plugins",
  "software-factory",
  POLICY_REL,
);
export const ROOT_UPDATE_INVENTORY_COMMAND = `${UPDATE_INVENTORY_COMMAND} ../..`;

export interface LicenseProblemLabels {
  prefix: string;
  lockfile: string;
  policy: string;
  inventory: string;
  updateCommand: string;
}

export const PLUGIN_PROBLEM_LABELS: LicenseProblemLabels = {
  prefix: LINT_PREFIX,
  lockfile: LOCKFILE_NAME,
  policy: POLICY_REL,
  inventory: INVENTORY_NAME,
  updateCommand: UPDATE_INVENTORY_COMMAND,
};

export const ROOT_PROBLEM_LABELS: LicenseProblemLabels = {
  prefix: ROOT_LINT_PREFIX,
  lockfile: LOCKFILE_NAME,
  policy: ROOT_POLICY_REL,
  inventory: INVENTORY_NAME,
  updateCommand: ROOT_UPDATE_INVENTORY_COMMAND,
};

export interface LicensePolicy {
  allowedLicenses: string[];
  exceptions: string[];
}

export interface LockfileEntry {
  spec: string;
  name: string;
  version: string;
  optionalDependencies: Record<string, string>;
  hasPlatformFilter: boolean;
}

export interface LicenseInventoryEntry {
  name: string;
  version: string;
  license: string;
  source: "installed" | "registry";
}

export interface LicenseInventory {
  lockfileHash: string;
  packages: Record<string, LicenseInventoryEntry>;
}

/** Splits a `name@version` spec (supporting scoped packages). */
function splitSpec(spec: string): { name: string; version: string } {
  const at = spec.lastIndexOf("@");
  if (at <= 0 || at === spec.length - 1) {
    throw new Error(`invalid lockfile package spec: ${JSON.stringify(spec)}`);
  }
  return { name: spec.slice(0, at), version: spec.slice(at + 1) };
}

/** Canonical SHA-256 of `bun.lock` text with line endings normalized. */
export function computeLockfileHash(raw: string): string {
  return createHash("sha256")
    .update(raw.replaceAll("\r\n", "\n"))
    .digest("hex");
}

function stringMap(value: unknown): Record<string, string> {
  if (!isJsonObject(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/** Parses `bun.lock` (JSONC) into unique resolved `name@version` entries. */
export function parseLockfile(raw: string): Map<string, LockfileEntry> {
  const parsed = Bun.JSONC.parse(raw) as unknown;
  if (!isJsonObject(parsed) || !isJsonObject(parsed.packages)) {
    throw new Error(`${LOCKFILE_NAME}: missing "packages" object`);
  }
  const entries = new Map<string, LockfileEntry>();
  for (const tuple of Object.values(parsed.packages)) {
    if (!Array.isArray(tuple) || typeof tuple[0] !== "string") {
      throw new Error(`${LOCKFILE_NAME}: invalid package entry tuple`);
    }
    const spec = tuple[0];
    const { name, version } = splitSpec(spec);
    const meta = isJsonObject(tuple[2]) ? tuple[2] : {};
    const optionalDependencies = stringMap(meta.optionalDependencies);
    const hasPlatformFilter =
      meta.os !== undefined ||
      meta.cpu !== undefined ||
      meta.libc !== undefined;
    const existing = entries.get(spec);
    if (existing) {
      Object.assign(existing.optionalDependencies, optionalDependencies);
      existing.hasPlatformFilter =
        existing.hasPlatformFilter || hasPlatformFilter;
    } else {
      entries.set(spec, {
        spec,
        name,
        version,
        optionalDependencies,
        hasPlatformFilter,
      });
    }
  }
  return entries;
}

/** Loads and validates `config/dependency-licenses.yaml`. */
export function loadLicensePolicy(
  policyFile: string,
  label = POLICY_REL,
): LicensePolicy {
  const parsed = YAML.parse(fs.readFileSync(policyFile, "utf8")) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error(`${label}: expected a YAML mapping`);
  }
  const asStringList = (key: string): string[] => {
    const val = parsed[key];
    if (
      !Array.isArray(val) ||
      val.some((item) => typeof item !== "string" || item.trim() === "")
    ) {
      throw new Error(`${label}: "${key}" must be a list of strings`);
    }
    return val;
  };
  return {
    allowedLicenses: asStringList("allowedLicenses"),
    exceptions: asStringList("exceptions"),
  };
}

/** Loads and validates `dependency-licenses.json`. */
export function loadInventory(inventoryFile: string): LicenseInventory {
  const parsed = JSON.parse(fs.readFileSync(inventoryFile, "utf8")) as unknown;
  if (
    !isJsonObject(parsed) ||
    typeof parsed.lockfileHash !== "string" ||
    !isJsonObject(parsed.packages)
  ) {
    throw new Error(
      `${INVENTORY_NAME}: expected { lockfileHash, packages } object`,
    );
  }
  const packages: Record<string, LicenseInventoryEntry> = {};
  for (const [spec, value] of Object.entries(parsed.packages)) {
    if (
      !isJsonObject(value) ||
      typeof value.name !== "string" ||
      typeof value.version !== "string" ||
      typeof value.license !== "string" ||
      (value.source !== "installed" && value.source !== "registry")
    ) {
      throw new Error(`${INVENTORY_NAME}: invalid entry for ${spec}`);
    }
    packages[spec] = {
      name: value.name,
      version: value.version,
      license: value.license,
      source: value.source,
    };
  }
  return { lockfileHash: parsed.lockfileHash, packages };
}

/**
 * Evaluates a parsed SPDX AST against an allowlist.
 * `OR` passes if either side passes (dual licensing); `AND` requires both.
 */
function isSpdxNodeAllowed(
  node: SpdxAstNode,
  allowed: ReadonlySet<string>,
): boolean {
  if ("conjunction" in node) {
    return node.conjunction === "or"
      ? isSpdxNodeAllowed(node.left, allowed) ||
          isSpdxNodeAllowed(node.right, allowed)
      : isSpdxNodeAllowed(node.left, allowed) &&
          isSpdxNodeAllowed(node.right, allowed);
  }
  if (node.plus) {
    return allowed.has(`${node.license}-or-later`) || allowed.has(node.license);
  }
  return allowed.has(node.license);
}

/** Checks one raw license string against the allowlist via `spdx-expression-parse`. */
function evaluateLicense(
  license: string,
  allowed: ReadonlySet<string>,
): { ok: true } | { ok: false; reason: string } {
  const trimmed = license.trim();
  if (trimmed === "") {
    return { ok: false, reason: "license is missing" };
  }
  let ast: SpdxAstNode;
  try {
    ast = parseSpdx(trimmed);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: `license "${trimmed}" is not a valid SPDX expression (${detail})`,
    };
  }
  if (!isSpdxNodeAllowed(ast, allowed)) {
    return {
      ok: false,
      reason: `license "${trimmed}" is outside the allowlist`,
    };
  }
  return { ok: true };
}

/**
 * Returns every `name@version` spec covered by `policy.exceptions`, including
 * platform-filtered `optionalDependencies` declared by an excepted package at
 * the exact version pinned in `bun.lock`.
 */
function exceptedSpecs(
  lockEntries: ReadonlyMap<string, LockfileEntry>,
  policy: LicensePolicy,
): Set<string> {
  const exceptionNames = new Set(policy.exceptions);
  const excepted = new Set<string>();
  for (const entry of lockEntries.values()) {
    if (!exceptionNames.has(entry.name)) continue;
    excepted.add(entry.spec);
    for (const [depName, depVersion] of Object.entries(
      entry.optionalDependencies,
    )) {
      const depSpec = `${depName}@${depVersion}`;
      const depEntry = lockEntries.get(depSpec);
      if (depEntry?.hasPlatformFilter) {
        excepted.add(depSpec);
      }
    }
  }
  return excepted;
}

export function checkSyncProblems(
  rawLock: string,
  lockEntries: ReadonlyMap<string, LockfileEntry>,
  inventory: LicenseInventory,
  labels: LicenseProblemLabels = PLUGIN_PROBLEM_LABELS,
): string[] {
  const problems: string[] = [];
  const missing = [...lockEntries.keys()]
    .filter((spec) => !Object.hasOwn(inventory.packages, spec))
    .sort();
  const stale = Object.keys(inventory.packages)
    .filter((spec) => !lockEntries.has(spec))
    .sort();
  for (const spec of missing) {
    problems.push(
      `${labels.prefix} ${spec} is missing from ${labels.inventory}; run \`${labels.updateCommand}\``,
    );
  }
  for (const spec of stale) {
    problems.push(
      `${labels.prefix} ${spec} is in ${labels.inventory} but not in ${labels.lockfile}; run \`${labels.updateCommand}\``,
    );
  }
  const actualHash = computeLockfileHash(rawLock);
  if (
    missing.length === 0 &&
    stale.length === 0 &&
    inventory.lockfileHash !== actualHash
  ) {
    problems.push(
      `${labels.prefix} ${labels.lockfile} changed since ${labels.inventory} was generated; run \`${labels.updateCommand}\``,
    );
  }
  return problems;
}

export function checkLicenseProblems(
  lockEntries: ReadonlyMap<string, LockfileEntry>,
  inventory: LicenseInventory,
  installed: ReadonlyMap<string, string>,
  policy: LicensePolicy,
  labels: LicenseProblemLabels = PLUGIN_PROBLEM_LABELS,
): string[] {
  const problems: string[] = [];
  const allowed = new Set(policy.allowedLicenses);
  const excepted = exceptedSpecs(lockEntries, policy);

  for (const spec of [...lockEntries.keys()].sort()) {
    const entry = inventory.packages[spec];
    if (entry === undefined) continue;
    const installedLicense = installed.get(spec);
    if (installedLicense !== undefined && installedLicense !== entry.license) {
      problems.push(
        `${labels.prefix} ${spec}: installed license "${installedLicense}" differs from ${labels.inventory} ("${entry.license}"); run \`${labels.updateCommand}\``,
      );
      continue;
    }
    if (excepted.has(spec)) continue;
    const verdict = evaluateLicense(entry.license, allowed);
    if (!verdict.ok) {
      problems.push(`${labels.prefix} ${spec}: ${verdict.reason}`);
    }
  }
  return problems;
}
