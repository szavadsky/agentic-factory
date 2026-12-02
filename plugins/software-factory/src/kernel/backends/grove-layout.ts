/** The committed grove layout: parsing, repo_dirs resolution and the version floor. */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import { canonicalPath } from "../../core/fs.js";
import { ConfigError, repoTarget, resolveLayoutFile } from "../config/load.js";
import type { Finding } from "../findings.js";
import type { GitBackEndRepo, LaunchTarget } from "../types.js";
import type { GroveLayout } from "./grove-types.js";

/**
 * The oldest `gw` release with `list -o json` and `delete --stdin --yes`.
 * Raising it means re-running the grove e2e
 * (`test/kernel/multirepo-grove.test.ts`) against the new release.
 */
export const GROVE_MIN_VERSION = "1.1.16";

/** The release the backend is tested against, and the install the test names. */
export const GROVE_INSTALL_COMMAND =
  "go install github.com/nicksenap/grove/cmd/gw@v1.1.21";

/** The version `gw --version` prints (`gw 1.1.21`), or undefined. */
export function groveVersion(text: string): string | undefined {
  return /^gw\s+v?(\d+\.\d+\.\d+)/m.exec(text)?.[1];
}

function versionParts(version: string): readonly number[] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match ? match.slice(1).map(Number) : undefined;
}

/** True when a `gw --version` line is at or above `floor`. */
export function groveMeetsFloor(
  text: string,
  floor: string = GROVE_MIN_VERSION,
): boolean {
  const bare = text.trim();
  const version = groveVersion(text) ?? (versionParts(bare) ? bare : "");
  const have = versionParts(version);
  const want = versionParts(floor);
  if (have === undefined || want === undefined) return false;
  for (let index = 0; index < want.length; index++) {
    if (have[index] !== want[index]) return have[index]! > want[index]!;
  }
  return true;
}

/** One goal-setup violation, blamed on the repo config's `gitBackEnd` key. */
function setupFinding(file: string, message: string): Finding {
  return { file, key: "gitBackEnd", message };
}

/**
 * The `gw` probe goal setup refuses on: the binary must be on PATH at or above
 * `GROVE_MIN_VERSION`. Every failure names the install command.
 */
export function grovePreflightFindings(file: string): Finding[] {
  const result = spawnSync("gw", ["--version"], {
    encoding: "utf8",
    timeout: 5_000,
  });
  const output = `${String(result.stdout ?? "")}\n${String(result.stderr ?? "")}`;
  const line = output
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry !== "");
  if (result.error) {
    const missing = (result.error as NodeJS.ErrnoException).code === "ENOENT";
    return [
      setupFinding(
        file,
        missing
          ? `gw is not on PATH; install it with: ${GROVE_INSTALL_COMMAND}`
          : `gw --version failed: ${result.error.message}; install ${GROVE_MIN_VERSION} or newer with: ${GROVE_INSTALL_COMMAND}`,
      ),
    ];
  }
  if (result.status !== 0) {
    return [
      setupFinding(
        file,
        `gw --version failed (${result.status ?? "no exit code"})${line ? `: ${line}` : ""}; install ${GROVE_MIN_VERSION} or newer with: ${GROVE_INSTALL_COMMAND}`,
      ),
    ];
  }
  const version = groveVersion(output);
  if (version === undefined) {
    return [
      setupFinding(
        file,
        `gw --version printed no version${line ? `: ${line}` : ""}; install ${GROVE_MIN_VERSION} or newer with: ${GROVE_INSTALL_COMMAND}`,
      ),
    ];
  }
  if (!groveMeetsFloor(version)) {
    return [
      setupFinding(
        file,
        `gw ${version} is older than the version floor ${GROVE_MIN_VERSION}; upgrade with: ${GROVE_INSTALL_COMMAND}`,
      ),
    ];
  }
  return [];
}

const presetSchema = z
  .object({ repos: z.array(z.string().min(1)).min(1) })
  .loose();

/** The committed layout: one preset naming the repos its `repo_dirs` hold. */
const layoutSchema = z
  .object({
    repo_dirs: z.array(z.string().min(1)).min(1),
    presets: z.record(z.string().min(1), presetSchema),
  })
  .loose();
function layoutError(file: string, key: string, message: string): ConfigError {
  return new ConfigError([{ file, key, message }]);
}

/** A `repo_dirs` entry is relative to the launch root (`repo` or `workspace`). */
function resolveRepoDir(
  target: LaunchTarget,
  value: string,
  file: string,
  index: number,
): string {
  if (path.isAbsolute(value) || value.startsWith("~")) {
    throw layoutError(
      file,
      `repo_dirs.${index}`,
      `repo_dirs entries must be relative to the ${target.kind === "workspace" ? "workspace" : "repo"} root: ${value}`,
    );
  }
  const resolved = path.resolve(target.root, value);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw layoutError(
      file,
      `repo_dirs.${index}`,
      `repo_dirs entry is not a directory: ${value}`,
    );
  }
  return resolved;
}

/** Checkouts under one scan dir, to the same depth and skips grove's walk uses. */
function scanCheckouts(
  dir: string,
  depth: number,
  found: string[],
  seen: Set<string>,
): void {
  if (depth > 3) return;
  let resolved: string;
  try {
    resolved = canonicalPath(dir);
  } catch {
    resolved = dir;
  }
  if (seen.has(resolved)) return;
  seen.add(resolved);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    if (
      name.startsWith(".") ||
      name === "node_modules" ||
      name === "__pycache__"
    ) {
      continue;
    }
    const child = path.join(dir, name);
    if (fs.existsSync(path.join(child, ".git"))) {
      found.push(child);
    } else {
      scanCheckouts(child, depth + 1, found, seen);
    }
  }
}

/** Every checkout name under the layout's scan dirs, by basename. */
function checkoutsByName(repoDirs: readonly string[]): Map<string, string[]> {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const dir of repoDirs) scanCheckouts(dir, 0, found, seen);
  const byName = new Map<string, string[]>();
  for (const root of found) {
    const name = path.basename(root);
    byName.set(name, [...(byName.get(name) ?? []), root]);
  }
  return byName;
}

/**
 * The checkout a preset name resolves to. A name two scan dirs both hold is
 * ambiguous and refused rather than picked silently.
 */
function checkoutFor(
  byName: ReadonlyMap<string, string[]>,
  name: string,
  file: string,
  repoDirs: readonly string[],
): string {
  const matches = byName.get(name) ?? [];
  const unique = [...new Set(matches.map(canonicalPath))];
  if (unique.length === 0) {
    throw layoutError(
      file,
      "presets",
      `preset repo "${name}" is not a checkout under repo_dirs (${repoDirs.join(", ")})`,
    );
  }
  if (unique.length > 1) {
    throw layoutError(
      file,
      "presets",
      `preset repo "${name}" is ambiguous under repo_dirs: ${unique.join(", ")}`,
    );
  }
  return unique[0]!;
}

/**
 * Reads the grove layout and resolves its single preset to checkouts. In `repo`
 * kind the carrier rule requires the preset to name the launch repo; in
 * `workspace` kind `repo_dirs` resolves against the workspace root and the
 * first preset repo is the kernel's primary.
 */
export function readLayout(
  targetOrRoot: LaunchTarget | string,
  layoutPath: string,
): GroveLayout {
  const target =
    typeof targetOrRoot === "string" ? repoTarget(targetOrRoot) : targetOrRoot;
  const file = resolveLayoutFile(target, layoutPath);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw layoutError(
      file,
      "gitBackEnd.layout",
      `grove layout is unreadable: ${(err as Error).message}`,
    );
  }
  let raw: Record<string, unknown>;
  try {
    raw = parseToml(text) as Record<string, unknown>;
  } catch (err) {
    throw layoutError(
      file,
      "(toml)",
      (err as Error).message.split("\n")[0] ?? "parse error",
    );
  }
  const parsed = layoutSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((issue) => ({
        file,
        key: issue.path.length > 0 ? issue.path.join(".") : "(root)",
        message: issue.message,
      })),
    );
  }
  const presetNames = Object.keys(parsed.data.presets);
  if (presetNames.length !== 1) {
    throw layoutError(
      file,
      "presets",
      `the layout must declare exactly one preset; found ${presetNames.length}`,
    );
  }
  const preset = presetNames[0]!;
  const repoDirs = parsed.data.repo_dirs.map((value, index) =>
    resolveRepoDir(target, value, file, index),
  );
  const byName = checkoutsByName(repoDirs);
  const repos = parsed.data.presets[preset]!.repos.map((name) => ({
    name,
    root: checkoutFor(byName, name, file, repoDirs),
  }));
  if (target.kind === "workspace") {
    return { file, raw, repoDirs, repos };
  }
  const primary = canonicalPath(target.root);
  if (!repos.some((repo) => canonicalPath(repo.root) === primary)) {
    throw layoutError(
      file,
      "presets",
      `preset "${preset}" must name the repo it is committed in: ${target.root}`,
    );
  }
  return {
    file,
    raw,
    repoDirs,
    repos: [
      ...repos.filter((repo) => canonicalPath(repo.root) === primary),
      ...repos.filter((repo) => canonicalPath(repo.root) !== primary),
    ],
  };
}

/** The project's repos in layout order, primary first. */
export function resolveGroveRepos(
  targetOrRoot: LaunchTarget | string,
  layoutPath: string,
): readonly GitBackEndRepo[] {
  return readLayout(targetOrRoot, layoutPath).repos;
}
