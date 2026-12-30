#!/usr/bin/env bun
/**
 * Release preparation: fold CHANGELOG.unreleased entries into a new versioned
 * section at the top of CHANGELOG.md and bump the plugin manifest version.
 *
 * Usage: bun scripts/release-prepare.ts <version> [--root <dir>] [--date <YYYY-MM-DD>]
 */
import fs from "node:fs";
import path from "node:path";
import { removeFileSync } from "../src/core/fs-retry.js";

const DEFAULT_ROOT = path.resolve(import.meta.dir, "../../..");
const PLUGIN_REL = path.join("plugins", "software-factory");
const MANIFEST_REL = path.join(".claude-plugin", "plugin.json");
const UNRELEASED_REL = "CHANGELOG.unreleased";
const CHANGELOG_REL = "CHANGELOG.md";
const SEMVER =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface PrepareOptions {
  pluginDir?: string;
  date?: string;
}

export interface PrepareResult {
  version: string;
  date: string;
  files: string[];
}

interface Semver {
  core: [number, number, number];
  prerelease: string | undefined;
}

/** True when `version` parses as semver (no leading `v`). */
export function isValidVersion(version: string): boolean {
  return SEMVER.test(version);
}

function parseVersion(version: string): Semver {
  const match = SEMVER.exec(version);
  if (!match) throw new Error(`invalid version "${version}": expected semver`);
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4],
  };
}

function comparePrerelease(left: string, right: string): number {
  const a = left.split(".");
  const b = right.split(".");
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Number(x) < Number(y) ? -1 : 1;
    if (xNumeric) return -1;
    if (yNumeric) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** Semver ordering: negative when a < b, zero when equal, positive when a > b. */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    const diff = (left.core[i] ?? 0) - (right.core[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === undefined) return 1;
  if (right.prerelease === undefined) return -1;
  return comparePrerelease(left.prerelease, right.prerelease);
}

/**
 * Body of the `## <version>` section (heading excluded, trimmed); undefined
 * when the changelog has no such section.
 */
export function changelogSection(
  text: string,
  version: string,
): string | undefined {
  const lines = text.split("\n");
  const heading = `## ${version}`;
  const start = lines.findIndex((line) => {
    const clean = line.replace(/\r$/, "");
    return clean === heading || clean.startsWith(`${heading} `);
  });
  if (start === -1) return undefined;
  const rest = lines.slice(start + 1);
  const next = rest.findIndex((line) => /^##\s/.test(line));
  const body = next === -1 ? rest : rest.slice(0, next);
  return body.join("\n").trim();
}

/** Repo-relative path with "/" separators, so messages read the same on every platform. */
export function repoRelative(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

function readManifestFile(root: string, file: string): Record<string, unknown> {
  if (!fs.existsSync(file)) {
    throw new Error(`missing plugin manifest: ${repoRelative(root, file)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(
      `plugin manifest is not valid JSON: ${(error as Error).message}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("plugin manifest must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function unreleasedEntries(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort();
}

function insertSection(text: string, heading: string, bullets: string): string {
  const trimmed = text.trimEnd();
  const section = `${heading}\n\n${bullets}`;
  const first = /^## /m.exec(trimmed);
  if (!first) return `${trimmed}\n\n${section}\n`;
  const intro = trimmed.slice(0, first.index).trimEnd();
  const rest = trimmed.slice(first.index);
  return `${intro}\n\n${section}\n\n${rest}\n`;
}

/** Fold unreleased entries into CHANGELOG.md and bump plugin.json and root package.json to `version`. */
export function prepareRelease(
  root: string,
  version: string,
  options: PrepareOptions = {},
): PrepareResult {
  if (!isValidVersion(version)) {
    throw new Error(`invalid version "${version}": expected semver`);
  }
  const resolvedRoot = path.resolve(root);
  const pluginDir =
    options.pluginDir !== undefined
      ? path.resolve(options.pluginDir)
      : path.join(resolvedRoot, PLUGIN_REL);
  const manifestFile = path.join(pluginDir, MANIFEST_REL);
  const manifest = readManifestFile(resolvedRoot, manifestFile);
  const rootPackageFile = path.join(resolvedRoot, "package.json");
  let rootPackage: Record<string, unknown> | undefined;
  if (fs.existsSync(rootPackageFile)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(rootPackageFile, "utf8"));
    } catch (error) {
      throw new Error(
        `package.json is not valid JSON: ${(error as Error).message}`,
      );
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error("package.json must be a JSON object");
    }
    rootPackage = parsed as Record<string, unknown>;
  }
  const current = manifest.version;
  if (typeof current !== "string" || !isValidVersion(current)) {
    throw new Error(
      `plugin manifest version is missing or not semver: ${JSON.stringify(current)}`,
    );
  }
  if (compareVersions(version, current) <= 0) {
    throw new Error(
      `version ${version} is not greater than current ${current}`,
    );
  }
  const date = options.date ?? new Date().toISOString().slice(0, 10);
  if (!DATE.test(date)) {
    throw new Error(`invalid date "${date}": expected YYYY-MM-DD`);
  }
  const changelogFile = path.join(resolvedRoot, CHANGELOG_REL);
  if (!fs.existsSync(changelogFile)) {
    throw new Error(`missing ${CHANGELOG_REL}`);
  }
  const changelog = fs.readFileSync(changelogFile, "utf8");
  if (changelogSection(changelog, version) !== undefined) {
    throw new Error(`CHANGELOG.md already has a section for ${version}`);
  }
  const unreleasedDir = path.join(resolvedRoot, UNRELEASED_REL);
  const files = unreleasedEntries(unreleasedDir);
  if (files.length === 0) {
    throw new Error("no unreleased changelog entries in CHANGELOG.unreleased/");
  }
  const bullets = files.map((name) => {
    const body = fs.readFileSync(path.join(unreleasedDir, name), "utf8").trim();
    return body.startsWith("- ") ? body : `- ${body}`;
  });
  const next = insertSection(
    changelog,
    `## ${version} — ${date}`,
    bullets.join("\n"),
  );
  fs.writeFileSync(changelogFile, next);
  fs.writeFileSync(
    manifestFile,
    `${JSON.stringify({ ...manifest, version }, null, 2)}\n`,
  );
  if (rootPackage !== undefined) {
    fs.writeFileSync(
      rootPackageFile,
      `${JSON.stringify({ ...rootPackage, version }, null, 2)}\n`,
    );
  }
  for (const name of files) removeFileSync(path.join(unreleasedDir, name));
  return { version, date, files };
}

interface PrepareArgs {
  root: string;
  version: string;
  date: string | undefined;
}

function parsePrepareArgs(argv: string[]): PrepareArgs {
  let root = DEFAULT_ROOT;
  let date: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (!arg.startsWith("--")) {
      if (positional.length > 0) {
        throw new Error(`unexpected argument "${arg}"`);
      }
      positional.push(arg);
      continue;
    }
    if (arg !== "--root" && arg !== "--date") {
      throw new Error(`unknown option "${arg}"`);
    }
    const value = argv[++i];
    if (value === undefined) throw new Error(`${arg} requires a value`);
    if (arg === "--root") root = path.resolve(value);
    else date = value;
  }
  const version = positional[0];
  if (version === undefined) {
    throw new Error(
      "usage: bun scripts/release-prepare.ts <version> [--root <dir>] [--date <YYYY-MM-DD>]",
    );
  }
  return { root, version, date };
}

if (import.meta.main) {
  try {
    const args = parsePrepareArgs(process.argv.slice(2));
    const result = prepareRelease(
      args.root,
      args.version,
      args.date === undefined ? {} : { date: args.date },
    );
    console.log(
      `prepared ${result.version} (${result.date}) from ${result.files.length} file(s)`,
    );
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
