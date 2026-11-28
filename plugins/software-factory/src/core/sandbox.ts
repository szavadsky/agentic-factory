import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHome } from "./env.js";
import type { SandboxCommand, TurnSandbox } from "./types.js";

export type { SandboxCommand, TurnSandbox } from "./types.js";

/** Resolves a list of host/home-relative paths and removes empty or duplicate entries. */
function normalizedDirs(dirs: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const dir of dirs) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    unique.add(path.resolve(expandHome(trimmed)));
  }
  return [...unique];
}

/**
 * Ensures writable harness state directories exist before bwrap binds them:
 * bwrap fails if a `--bind` source path does not exist on the host.
 */
export function ensureSandboxDirs(dirs: readonly string[]): string[] {
  const resolved = normalizedDirs(dirs);
  for (const dir of resolved) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return resolved;
}

/**
 * Derives a per-turn sandbox profile with identity `--bind` mounts for the
 * turn's working dir, outcome dir, launch session dir, TMPDIR and extra rw
 * paths (addDirs, per-harness state dirs). The kernel records root is masked
 * with `--tmpfs` unless this turn's step is granted it `--ro-bind`; either way
 * the root stays read-only, and the turn's own record dir, which holds its
 * outcome, is the one writable path re-bound inside it.
 */
export function turnSandbox(
  base: SandboxCommand,
  turn: TurnSandbox,
): SandboxCommand {
  const rwDirs = normalizedDirs([
    turn.cwd,
    turn.outcomeDir,
    turn.sessionDir,
    os.tmpdir(),
    ...turn.extraRw,
  ]);
  const recordsRoot = turn.records.root.trim()
    ? path.resolve(expandHome(turn.records.root))
    : "";
  // bwrap creates neither a tmpfs nor a bind destination whose path is absent.
  if (recordsRoot) fs.mkdirSync(recordsRoot, { recursive: true });
  const outcomeDir = turn.outcomeDir.trim()
    ? path.resolve(expandHome(turn.outcomeDir))
    : "";
  const outcomeRel =
    recordsRoot === "" ? "" : path.relative(recordsRoot, outcomeDir);
  const outcomeInside =
    outcomeRel !== "" &&
    !outcomeRel.startsWith("..") &&
    !path.isAbsolute(outcomeRel);
  const bind = (dir: string): string[] => ["--bind", dir, dir];
  const earlyDirs = outcomeInside
    ? rwDirs.filter((dir) => dir !== outcomeDir)
    : rwDirs;
  const lateBinds = outcomeInside ? bind(outcomeDir) : [];
  // The mask follows every rw bind, so no ancestor bind can re-expose the root.
  const recordsArgs =
    recordsRoot === ""
      ? []
      : turn.records.grant
        ? ["--ro-bind", recordsRoot, recordsRoot, ...lateBinds]
        : [
            "--tmpfs",
            recordsRoot,
            ...lateBinds,
            // A tmpfs starts writable; the root itself must not be.
            "--remount-ro",
            recordsRoot,
          ];
  return {
    binary: base.binary,
    args: [...base.args, ...earlyDirs.flatMap(bind), ...recordsArgs],
  };
}

/** An executable and argv, prefixed by an explicit wrapper and `--` when given. */
export function sandboxedSpec(
  executable: string,
  args: readonly string[],
  sandbox?: SandboxCommand,
): { executable: string; args: string[] } {
  if (!sandbox) return { executable, args: [...args] };
  return {
    executable: sandbox.binary,
    args: [...sandbox.args, "--", executable, ...args],
  };
}
