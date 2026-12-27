/**
 * Harness config files installed under a turn's cwd. The factory replaces or
 * removes only what it installed itself: it keeps the hashes of its own
 * contents outside the working tree, so a file the repository tracks or the
 * user wrote is never touched.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeTextAtomic } from "../core/atomic-write.js";
import { isENOENT } from "../core/fs.js";
import { git } from "../core/git/exec.js";

const HASH_CHARS = 16;

/** A short stable name for one content. */
export function installHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, HASH_CHARS);
}

export async function readIfPresent(file: string): Promise<string | undefined> {
  try {
    return await fs.promises.readFile(file, "utf8");
  } catch (error) {
    if (isENOENT(error)) return undefined;
    throw error;
  }
}

/** The git checkout a config is installed in. */
interface Checkout {
  /** This worktree's own git directory. */
  gitDir: string;
  /** A worktree beside the main checkout, as the factory creates them. */
  linked: boolean;
  /** The clone's `info/exclude`, which its worktrees share. */
  excludeFile: string;
  excluded: string;
  /** The exclude line that hides the installed file. */
  line: string;
}

/** Absent outside a git checkout. */
async function checkoutOf(
  cwd: string,
  relative: string,
): Promise<Checkout | undefined> {
  const args = ["--show-prefix", "--git-dir", "--git-common-dir"];
  const resolved = await git(
    cwd,
    ["rev-parse", "--git-path", "info/exclude", ...args],
    { allowFail: true },
  );
  if (resolved.code !== 0) return undefined;
  const [exclude = "", prefix = "", gitDir = "", commonDir = ""] =
    resolved.stdout.split(/\r?\n/);
  const excludeFile = path.resolve(cwd, exclude);
  const pattern = `${prefix}${relative}`.replace(/[\\*?[\]!#\s]/g, "\\$&");
  return {
    gitDir: path.resolve(cwd, gitDir),
    linked: path.resolve(cwd, gitDir) !== path.resolve(cwd, commonDir),
    excludeFile,
    excluded: (await readIfPresent(excludeFile)) ?? "",
    // A pattern without a slash would match in every directory.
    line: pattern.includes("/") ? pattern : `/${pattern}`,
  };
}

function hidesInstalled({ excluded, line }: Checkout): boolean {
  return excluded.split(/\r?\n/).includes(line);
}

async function excludeInstalled(checkout: Checkout): Promise<void> {
  if (hidesInstalled(checkout)) return;
  const { excludeFile, excluded, line } = checkout;
  await fs.promises.mkdir(path.dirname(excludeFile), { recursive: true });
  await fs.promises.appendFile(
    excludeFile,
    `${excluded && !excluded.endsWith("\n") ? "\n" : ""}${line}\n`,
    "utf8",
  );
}

async function isTracked(cwd: string, relative: string): Promise<boolean> {
  const listed = await git(
    cwd,
    ["ls-files", "--error-unmatch", "--", relative],
    { allowFail: true },
  );
  return listed.code === 0;
}

/** The deepest existing ancestor of `file`, links resolved. */
async function realAncestor(file: string): Promise<string> {
  const parent = path.dirname(file);
  try {
    return await fs.promises.realpath(parent);
  } catch (error) {
    if (!isENOENT(error) || parent === file) throw error;
    return realAncestor(parent);
  }
}

/** A linked directory can lead a relative path out of the cwd; writing there would change shared files. */
async function assertInside(cwd: string, target: string): Promise<void> {
  const root = await fs.promises.realpath(cwd);
  const relative = path.relative(root, await realAncestor(target));
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(
      `${target} leads outside ${cwd} through a link; the harness config is not installed there`,
    );
  }
}

/** Where a config goes, what is there now, and the hashes of what the factory put there. */
interface InstallSite {
  target: string;
  current: string | undefined;
  checkout: Checkout | undefined;
  /** Beside the worktree's git data, so it goes when the worktree does. */
  recordFile: string;
  /** Absent when the factory never recorded an install here. */
  installed: string[] | undefined;
}

async function installSite(
  stateRoot: string,
  cwd: string,
  relative: string,
): Promise<InstallSite> {
  const target = path.join(cwd, relative);
  await assertInside(cwd, target);
  const checkout = await checkoutOf(cwd, relative);
  const recordFile = path.join(
    checkout?.gitDir ?? path.join(stateRoot, "harness-config"),
    `factory-installed-${installHash(path.resolve(target))}`,
  );
  // The record before the file: a concurrent install of the same content must not look foreign.
  const installed = (await readIfPresent(recordFile))?.split("\n");
  return {
    target,
    current: await readIfPresent(target),
    checkout,
    recordFile,
    installed,
  };
}

/** Whether the file in place may be replaced. */
function isReplaceable(site: InstallSite): boolean {
  const { checkout, current, installed } = site;
  if (current === undefined) return true;
  if (installed) return installed.includes(installHash(current));
  // Earlier releases kept no record; in a worktree the exclude line is theirs.
  return checkout !== undefined && checkout.linked && hidesInstalled(checkout);
}

/**
 * Installs one config at its path under the turn's cwd, git-ignored there, so
 * `git status` stays clean and the merge queue's `clean -fd` keeps it.
 */
export async function installInCwd(
  stateRoot: string,
  cwd: string,
  relative: string,
  text: string,
): Promise<void> {
  const site = await installSite(stateRoot, cwd, relative);
  const { target, current, checkout, recordFile } = site;
  if (checkout && (await isTracked(cwd, relative))) {
    throw new Error(
      `${target} is tracked: the harness config would overwrite repository content; untrack it or move it aside`,
    );
  }
  if (current !== text && !isReplaceable(site)) {
    throw new Error(
      `${target} is not the factory's: the harness config would overwrite it; move it aside`,
    );
  }
  if (checkout) await excludeInstalled(checkout);
  if (current === text) {
    // A record left by an interrupted replacement also names the content it
    // replaces; keep only the one in place.
    if (site.installed) await writeTextAtomic(recordFile, installHash(text));
    return;
  }
  // Both contents until the file is in place: a stop in between must not leave
  // the factory's own file unowned.
  const next = installHash(text);
  const own = current === undefined ? next : `${installHash(current)}\n${next}`;
  await writeTextAtomic(recordFile, own);
  await writeTextAtomic(target, text);
  if (own !== next) await writeTextAtomic(recordFile, next);
}

/**
 * Removes a config an earlier launch installed, so the harness stops reading
 * it. Ownership ends either way: the record is emptied, not deleted, so no
 * later file at this path is mistaken for the factory's.
 */
export async function removeInstalled(
  stateRoot: string,
  cwd: string,
  relative: string,
): Promise<void> {
  const { target, current, installed, recordFile } = await installSite(
    stateRoot,
    cwd,
    relative,
  );
  const owned =
    current !== undefined &&
    installed?.includes(installHash(current)) &&
    !(await isTracked(cwd, relative));
  if (owned) await fs.promises.rm(target, { force: true });
  await writeTextAtomic(recordFile, "");
}
