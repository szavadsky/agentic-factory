#!/usr/bin/env bun
/**
 * Release check: validates a release PR tree — plugin.json version beats every
 * existing `v*` tag, CHANGELOG.md carries the version's section,
 * CHANGELOG.unreleased/ holds nothing but `.gitkeep`, and the release packs
 * with a packed CLI that answers `--help`.
 *
 * Usage: bun scripts/release-check.ts [--root <dir>] [--skip-pack] [--sync-only] [--no-tags-from-git]
 *
 * `--sync-only` validates only the root install sync (package
 * version/dependencies and skills mirror); the lint gate runs the same
 * rules on the tree under test.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { packRelease } from "./pack-release.js";
import { stampScratchOwner } from "../src/core/scratch-owner.js";
import { walkFiles } from "../src/core/files.js";
import {
  changelogSection,
  compareVersions,
  isValidVersion,
} from "./release-prepare.js";

const DEFAULT_ROOT = path.resolve(import.meta.dir, "../../..");
const PLUGIN_REL = path.join("plugins", "software-factory");
const MANIFEST_REL = path.join(".claude-plugin", "plugin.json");

/** What the pack script returns; matches `pack-release.ts`. */
export interface PackResult {
  dir: string;
  tarball: string;
  version: string;
}

/** Packs the plugin; injectable in tests. */
export type PackFn = (options: {
  pluginDir: string;
  outDir: string;
}) => PackResult;

export interface ReleaseCheckOptions {
  pluginDir?: string;
  /** Explicit tag list; when set, git is not consulted. */
  tags?: readonly string[];
  /** Read existing `v*` tags from git; default true. */
  tagsFromGit?: boolean;
  skipPack?: boolean;
  /**
   * Validate only the root install sync; the lint gate runs this mode so
   * mirror drift cannot land.
   */
  syncOnly?: boolean;
  pack?: PackFn;
}

function readPluginVersion(
  root: string,
  pluginDir: string,
  problems: string[],
): string | undefined {
  const file = path.join(pluginDir, MANIFEST_REL);
  if (!fs.existsSync(file)) {
    problems.push(`missing plugin manifest: ${path.relative(root, file)}`);
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    problems.push(
      `plugin manifest is not valid JSON: ${(error as Error).message}`,
    );
    return undefined;
  }
  const version =
    typeof parsed === "object" && parsed !== null
      ? (parsed as { version?: unknown }).version
      : undefined;
  if (typeof version !== "string" || !isValidVersion(version)) {
    problems.push("plugin manifest version is missing or not semver");
    return undefined;
  }
  return version;
}

function gitTagList(root: string, problems: string[]): string[] {
  const run = spawnSync("git", ["-C", root, "tag", "--list", "v*"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (run.error !== undefined) {
    problems.push(`could not list git tags: ${run.error.message}`);
    return [];
  }
  if (run.status !== 0) {
    const detail = run.stderr.trim().split("\n")[0] ?? "";
    problems.push(`could not list git tags: ${detail || `exit ${run.status}`}`);
    return [];
  }
  return run.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function latestTagVersion(tags: readonly string[]): string | undefined {
  let latest: string | undefined;
  for (const tag of tags) {
    if (!tag.startsWith("v")) continue;
    const version = tag.slice(1);
    if (!isValidVersion(version)) continue;
    if (latest === undefined || compareVersions(version, latest) > 0) {
      latest = version;
    }
  }
  return latest;
}

function checkVersion(
  root: string,
  pluginDir: string,
  options: ReleaseCheckOptions,
  problems: string[],
): string | undefined {
  const version = readPluginVersion(root, pluginDir, problems);
  if (version === undefined) return undefined;
  const tags =
    options.tags !== undefined
      ? options.tags
      : options.tagsFromGit === false
        ? []
        : gitTagList(root, problems);
  const latest = latestTagVersion(tags);
  if (latest !== undefined && compareVersions(version, latest) <= 0) {
    problems.push(
      `version ${version} is not greater than existing tag v${latest}`,
    );
  }
  return version;
}

function checkChangelog(
  root: string,
  version: string,
  problems: string[],
): void {
  const file = path.join(root, "CHANGELOG.md");
  if (!fs.existsSync(file)) {
    problems.push("missing CHANGELOG.md");
    return;
  }
  const section = changelogSection(fs.readFileSync(file, "utf8"), version);
  if (section === undefined || section.trim() === "") {
    problems.push(`CHANGELOG.md has no "## ${version}" section`);
  }
}

function checkUnreleased(root: string, problems: string[]): void {
  const dir = path.join(root, "CHANGELOG.unreleased");
  if (!fs.existsSync(dir)) {
    problems.push("missing CHANGELOG.unreleased/ directory");
    return;
  }
  for (const entry of fs.readdirSync(dir).sort()) {
    if (entry === ".gitkeep") continue;
    problems.push(`CHANGELOG.unreleased/ contains unreleased entry "${entry}"`);
  }
}

function isPackageJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameDependencyMap(left: unknown, right: unknown): boolean {
  const normalize = (value: unknown): Record<string, unknown> | undefined => {
    if (value === undefined || value === null) return {};
    if (!isPackageJsonObject(value)) return undefined;
    return value;
  };
  const a = normalize(left);
  const b = normalize(right);
  if (a === undefined || b === undefined) return false;
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const key = aKeys[i] as string;
    if (key !== (bKeys[i] as string)) return false;
    if (String(a[key]) !== String(b[key])) return false;
  }
  return true;
}

function repoRelative(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

function skillMirrorProblems(
  root: string,
  pluginDir: string,
  problems: string[],
): void {
  const rootSkills = path.join(root, "skills");
  const pluginSkills = path.join(pluginDir, "skills");
  const rootFiles = new Set(
    walkFiles(rootSkills, () => true).map((file) =>
      path.relative(rootSkills, file).split(path.sep).join("/"),
    ),
  );
  const pluginFiles = walkFiles(pluginSkills, () => true).map((file) =>
    path.relative(pluginSkills, file).split(path.sep).join("/"),
  );
  const pluginSet = new Set(pluginFiles);
  for (const rel of pluginFiles) {
    const source = path.join(pluginSkills, rel);
    const mirror = path.join(rootSkills, rel);
    if (!rootFiles.has(rel)) {
      problems.push(
        `skills/${rel} is missing from the root mirror (copy of plugins/software-factory/skills/${rel})`,
      );
      continue;
    }
    if (!fs.readFileSync(mirror).equals(fs.readFileSync(source))) {
      problems.push(
        `skills/${rel} differs from plugins/software-factory/skills/${rel}`,
      );
    }
  }
  for (const rel of rootFiles) {
    if (!pluginSet.has(rel)) {
      problems.push(
        `skills/${rel} has no plugins/software-factory/skills/${rel} source`,
      );
    }
  }
}

function readRootPackage(
  root: string,
  problems: string[],
): Record<string, unknown> | undefined {
  const file = path.join(root, "package.json");
  if (!fs.existsSync(file)) {
    problems.push("missing root package.json");
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    problems.push(
      `root package.json is not valid JSON: ${(error as Error).message}`,
    );
    return undefined;
  }
  if (!isPackageJsonObject(parsed)) {
    problems.push("root package.json is not an object");
    return undefined;
  }
  return parsed;
}

function rootPackageShapeProblems(
  root: string,
  pkg: Record<string, unknown>,
  version: string | undefined,
  problems: string[],
): void {
  if (version !== undefined && pkg.version !== version) {
    problems.push(
      `root package.json version ${typeof pkg.version === "string" ? pkg.version : String(pkg.version)} does not match plugin manifest version ${version}`,
    );
  }
  if (!isPackageJsonObject(pkg.omp)) {
    problems.push(`root package.json "omp" is missing or not an object`);
  }
  const factoryBin = isPackageJsonObject(pkg.bin) ? pkg.bin.factory : undefined;
  if (typeof factoryBin !== "string" || factoryBin.length === 0) {
    problems.push(`root package.json bin.factory is missing`);
    return;
  }
  const target = path.resolve(root, factoryBin);
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    problems.push(
      `root package.json bin.factory target does not exist: ${repoRelative(root, target)}`,
    );
  }
}

function pluginPackageDependencies(
  pluginDir: string,
  problems: string[],
): Record<string, unknown> | undefined {
  const file = path.join(pluginDir, "package.json");
  if (!fs.existsSync(file)) {
    problems.push("missing plugin package.json");
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    problems.push(
      `plugin package.json is not valid JSON: ${(error as Error).message}`,
    );
    return undefined;
  }
  if (!isPackageJsonObject(parsed)) {
    problems.push("plugin package.json is not an object");
    return undefined;
  }
  return parsed;
}

function checkRootInstall(
  root: string,
  pluginDir: string,
  version: string | undefined,
  problems: string[],
): void {
  const rootPkg = readRootPackage(root, problems);
  if (rootPkg !== undefined) {
    rootPackageShapeProblems(root, rootPkg, version, problems);
    const pluginPkg = pluginPackageDependencies(pluginDir, problems);
    if (pluginPkg !== undefined) {
      for (const field of ["dependencies", "optionalDependencies"] as const) {
        if (!sameDependencyMap(rootPkg[field], pluginPkg[field])) {
          problems.push(
            `root package.json ${field} do not match plugin package.json ${field}`,
          );
        }
      }
    }
  }
  skillMirrorProblems(root, pluginDir, problems);
}

function smokePacked(pack: PackResult, problems: string[]): void {
  const cli = path.join(pack.dir, "bin", "factory.js");
  if (!fs.existsSync(cli)) {
    problems.push("packed CLI is missing: bin/factory.js");
    return;
  }
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "factory-release-smoke-"));
  stampScratchOwner(cwd);
  try {
    const run = spawnSync(process.execPath, [cli, "--help"], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
    });
    if (run.error !== undefined) {
      problems.push(`packed CLI --help failed: ${run.error.message}`);
      return;
    }
    if (run.status !== 0) {
      const detail =
        (run.stderr || run.stdout).trim().split("\n")[0] ??
        `exit ${run.status}`;
      problems.push(
        `packed CLI --help failed: ${detail || `exit ${run.status}`}`,
      );
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

function checkPack(
  pluginDir: string,
  version: string,
  options: ReleaseCheckOptions,
  problems: string[],
): void {
  const outDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "factory-release-pack-"),
  );
  stampScratchOwner(outDir);
  try {
    const pack = options.pack ?? packRelease;
    let result: PackResult;
    try {
      result = pack({ pluginDir, outDir });
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      const message = raw.replace(/\s+/g, " ").trim();
      problems.push(`pack failed: ${message}`);
      return;
    }
    if (result.version !== version) {
      problems.push(
        `packed version ${result.version} does not match plugin manifest ${version}`,
      );
      return;
    }
    smokePacked(result, problems);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

/** Problems in a release PR tree; empty when the tree is release-ready. */
export function releaseCheckProblems(
  root: string,
  options: ReleaseCheckOptions = {},
): string[] {
  const resolvedRoot = path.resolve(root);
  const pluginDir =
    options.pluginDir !== undefined
      ? path.resolve(options.pluginDir)
      : path.join(resolvedRoot, PLUGIN_REL);
  const problems: string[] = [];
  if (options.syncOnly === true) {
    const version = readPluginVersion(resolvedRoot, pluginDir, problems);
    checkRootInstall(resolvedRoot, pluginDir, version, problems);
    return problems;
  }
  const version = checkVersion(resolvedRoot, pluginDir, options, problems);
  if (version !== undefined) {
    checkChangelog(resolvedRoot, version, problems);
  }
  checkUnreleased(resolvedRoot, problems);
  checkRootInstall(resolvedRoot, pluginDir, version, problems);
  if (version !== undefined && options.skipPack !== true) {
    checkPack(pluginDir, version, options, problems);
  }
  return problems;
}

interface CheckArgs {
  root: string;
  tagsFromGit: boolean;
  skipPack: boolean;
  syncOnly: boolean;
}

function parseCheckArgs(argv: string[]): CheckArgs {
  let root = DEFAULT_ROOT;
  let tagsFromGit = true;
  let skipPack = false;
  let syncOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--root") {
      const value = argv[++i];
      if (value === undefined) throw new Error("--root requires a directory");
      root = path.resolve(value);
    } else if (arg === "--tags-from-git") {
      tagsFromGit = true;
    } else if (arg === "--no-tags-from-git") {
      tagsFromGit = false;
    } else if (arg === "--skip-pack") {
      skipPack = true;
    } else if (arg === "--sync-only") {
      syncOnly = true;
    } else {
      throw new Error(`unknown option "${arg ?? ""}"`);
    }
  }
  return { root, tagsFromGit, skipPack, syncOnly };
}

if (import.meta.main) {
  let args: CheckArgs;
  try {
    args = parseCheckArgs(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
  const problems = releaseCheckProblems(args.root, {
    tagsFromGit: args.tagsFromGit,
    skipPack: args.skipPack,
    syncOnly: args.syncOnly,
  });
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exit(1);
  console.log("release check: ok");
}
