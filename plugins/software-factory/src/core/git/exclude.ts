/** Repo-local `.git/info/exclude` helpers for factory-managed local files. */

import fs from "node:fs";
import path from "node:path";
import { isENOENT } from "../fs.js";
import { KeyedMutex } from "../mutex.js";
import { git, GitError } from "./exec.js";
import type { GitExcludeEntry } from "./types.js";

const excludeLocks = new KeyedMutex();

function formatExcludeLine(prefix: string, relative: string): string {
  const pattern = `${prefix}${relative}`.replace(/[\\*?[\]!#\s]/g, "\\$&");
  // A pattern without a slash would match in every directory.
  return pattern.includes("/") ? pattern : `/${pattern}`;
}

async function readExcludeText(file: string): Promise<string> {
  try {
    return await fs.promises.readFile(file, "utf8");
  } catch (err) {
    if (isENOENT(err)) return "";
    throw err;
  }
}

/** True when `excluded` already lists `line` as a standalone entry. */
export function hasExcludeLine(excluded: string, line: string): boolean {
  return excluded.split(/\r?\n/).includes(line);
}

/**
 * Resolves the shared `info/exclude` file and anchored pattern for `relative`
 * under `cwd`, or undefined outside a git work tree.
 */
export async function resolveGitExclude(
  cwd: string,
  relative: string,
): Promise<GitExcludeEntry | undefined> {
  const args = [
    "rev-parse",
    "--is-inside-work-tree",
    "--git-path",
    "info/exclude",
    "--show-prefix",
    "--git-dir",
    "--git-common-dir",
  ];
  const resolved = await git(cwd, args, {
    allowFail: true,
    stripNewline: false,
  });
  if (resolved.code !== 0) {
    if (/not a git repository/i.test(resolved.stderr)) return undefined;
    throw new GitError(
      args.join(" "),
      resolved.code,
      resolved.stderr,
      resolved.stdout,
    );
  }
  const [inside = "", exclude = "", prefix = "", gitDir = "", commonDir = ""] =
    resolved.stdout.split(/\r?\n/);
  if (inside.trim() !== "true") return undefined;
  const resolvedGitDir = path.resolve(cwd, gitDir);
  return {
    gitDir: resolvedGitDir,
    linked: resolvedGitDir !== path.resolve(cwd, commonDir),
    excludeFile: path.resolve(cwd, exclude),
    line: formatExcludeLine(prefix, relative),
  };
}

/** True when `relative` under `cwd` is tracked in git. */
export async function isGitTracked(
  cwd: string,
  relative: string,
): Promise<boolean> {
  const listed = await git(
    cwd,
    ["ls-files", "--error-unmatch", "--", relative],
    { allowFail: true },
  );
  return listed.code === 0;
}

/** True when gitignore rules (including `info/exclude`) ignore `relative`. */
export async function isGitIgnored(
  cwd: string,
  relative: string,
): Promise<boolean> {
  const res = await git(
    cwd,
    ["check-ignore", "--no-index", "-q", "--", relative],
    { allowFail: true },
  );
  return res.code === 0;
}

/** Appends `line` to `excludeFile` if absent, serialized per file. */
export async function appendExcludeLine(
  excludeFile: string,
  line: string,
): Promise<void> {
  await excludeLocks.runExclusive(path.resolve(excludeFile), async () => {
    const excluded = await readExcludeText(excludeFile);
    if (hasExcludeLine(excluded, line)) return;
    await fs.promises.mkdir(path.dirname(excludeFile), { recursive: true });
    await fs.promises.appendFile(
      excludeFile,
      `${excluded && !excluded.endsWith("\n") ? "\n" : ""}${line}\n`,
      "utf8",
    );
  });
}
