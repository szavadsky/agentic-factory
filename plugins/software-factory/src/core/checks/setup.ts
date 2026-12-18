import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { git } from "../git/exec.js";
import { runProcess } from "../proc.js";
import { tailCap } from "./types.js";
import type { SetupResult } from "./types.js";

export type { SetupResult } from "./types.js";

/**
 * Dependency/bootstrap setup for a worktree before verification gates (§9).
 *
 * Every item/merge runs in its own git worktree. A fresh worktree has no
 * installed dependencies (no `node_modules`, no `.venv`), so a gate such as
 * `bun --cwd=... run typecheck` fails with an environment error
 * (`TS2688: Cannot find type definition file for 'bun'`) that says nothing
 * about the item's diff — the wave-1-merge class where every spike died
 * terminally on gates it could not influence. The project declares its setup
 * in `infra.setup` (e.g. `bun install`, `uv sync`); run those commands in the
 * worktree before running gates.
 *
 * Runs sequentially, stops at the first failure, and never throws: callers
 * decide whether an environment failure fails the merge/check. This runner
 * caches nothing itself; a caller that keeps its worktree between runs asks
 * `ensureWorktreeSetup`, which skips the commands only when the worktree's
 * lockfile and commands are unchanged.
 */
async function runWorktreeSetup(opts: {
  commands: string[];
  cwd: string;
  timeoutSec?: number;
  outputBytes?: number;
}): Promise<SetupResult> {
  const commands = (opts.commands ?? []).filter(
    (c) => typeof c === "string" && c.trim().length > 0,
  );
  const timeoutSec =
    opts.timeoutSec && opts.timeoutSec > 0 ? opts.timeoutSec : 900;
  const outputBytes =
    opts.outputBytes && opts.outputBytes > 0 ? opts.outputBytes : 4096;
  const ran: string[] = [];
  const start = Date.now();

  for (const cmd of commands) {
    const res = await runProcess({
      cmd,
      cwd: opts.cwd,
      timeoutSec,
      maxOutputBytes: outputBytes,
    });
    if (res.timedOut) {
      return {
        ok: false,
        commands,
        ran,
        durationMs: Date.now() - start,
        failedCommand: cmd,
        error: `setup command timed out after ${timeoutSec}s: ${cmd}${res.cleanupUnresolved ? `; ${res.cleanupUnresolved}` : ""}`,
      };
    }
    if (res.code !== 0) {
      const out = tailCap(`${res.stdout}\n${res.stderr}`.trim(), 1000);
      return {
        ok: false,
        commands,
        ran,
        durationMs: Date.now() - start,
        failedCommand: cmd,
        error: `setup command failed with exit code ${res.code}: ${cmd}${out ? `\n${out}` : ""}`,
      };
    }
    ran.push(cmd);
  }

  return { ok: true, commands, ran, durationMs: Date.now() - start };
}

/** Dependency-manifest basenames (`bun.lock`, `package-lock.json`, `Cargo.lock`, ...). */
const LOCKFILE = /^(?:.*[-.])?(?:lock|lockb)(?:\.[^/]*)?$/i;
/** `go.sum` is the lockfile of the Go ecosystem. */
const GO_SUM = /^go\.sum$/;

/**
 * The worktree's marker file and `HEAD^{tree}`, from one spawn. `rev-parse`
 * echoes an unresolvable name and exits non-zero, so an unborn HEAD yields the
 * marker with no tree; outside a repo nothing is printed.
 */
async function probeWorktree(
  cwd: string,
): Promise<{ marker: string | null; tree: string | null }> {
  const res = await git(cwd, ["rev-parse", "--git-dir", "HEAD^{tree}"], {
    allowFail: true,
  });
  const [gitDir, tree] = res.stdout.split("\n").map((line) => line.trim());
  if (!gitDir) return { marker: null, tree: null };
  return {
    marker: path.join(path.resolve(cwd, gitDir), "factory-setup"),
    tree: res.code === 0 && tree ? tree : null,
  };
}

/** The setup fingerprint: the commands plus every tracked lockfile's content. */
async function setupFingerprint(
  cwd: string,
  commands: readonly string[],
  tree: string | null,
): Promise<string | null> {
  const listed = await git(cwd, ["ls-files", "-z"], { allowFail: true });
  if (listed.code !== 0) return null;
  const files = listed.stdout
    .split("\0")
    .filter((file) => {
      const base = file.slice(file.lastIndexOf("/") + 1);
      return LOCKFILE.test(base) || GO_SUM.test(base);
    })
    .sort();
  const hash = createHash("sha256").update(commands.join("\0"));
  if (files.length === 0) {
    // No lockfile names the dependencies: any change may change the install.
    if (!tree) return null;
    return hash.update(`\0tree:${tree}`).digest("hex");
  }
  for (const file of files) {
    hash.update(`\0${file}\0`).update(fs.readFileSync(path.join(cwd, file)));
  }
  return hash.digest("hex");
}

/**
 * Runs the repo's setup commands unless this worktree already ran them under
 * the same fingerprint. Returns the skipped-run `undefined`, or the run's own
 * result; a failed run leaves no marker, so the next call tries again.
 */
export async function ensureWorktreeSetup(opts: {
  commands: readonly string[];
  cwd: string;
}): Promise<SetupResult | undefined> {
  const commands = opts.commands.filter((c) => c.trim().length > 0);
  if (commands.length === 0) return undefined;
  const { marker, tree } = await probeWorktree(opts.cwd);
  const fingerprint = await setupFingerprint(opts.cwd, commands, tree);
  if (marker && fingerprint) {
    try {
      if (fs.readFileSync(marker, "utf8").trim() === fingerprint)
        return undefined;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  const setup = await runWorktreeSetup({ commands, cwd: opts.cwd });
  if (setup.ok && marker && fingerprint) {
    fs.writeFileSync(marker, `${fingerprint}\n`, "utf8");
  }
  return setup;
}
