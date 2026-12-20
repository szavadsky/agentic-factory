/**
 * The macOS driver: process state and seam markers come from `ps`, and
 * working directories from `lsof`, since there is no `/proc`. The sandbox
 * wrapper renders a `sandbox-exec` profile instead of bwrap's bind mounts.
 */

import fs from "node:fs";
import nodeOs from "node:os";
import path from "node:path";
import { expandHome } from "../env.js";
import { SEAM_ENV } from "../seam-marker.js";
import {
  consoleApi,
  errorCode,
  noJobApi,
  normalizedDirs,
  packageBinaryApi,
  pathApi,
  posixSpawnApi,
  posixTempRoot,
  priorityApi,
  signalApi,
} from "./shared.js";
import type {
  LockingProcess,
  Os,
  OsPrimitives,
  OsProcess,
  SandboxCommand,
  TurnSandbox,
} from "./types.js";

const PS = "/bin/ps";
const PS_ARGS = ["-axo", "pid=,ppid=,pgid=,stat="] as const;
const PS_START_ARGS = ["-o", "lstart=", "-p"] as const;
const PS_STAT_ARGS = ["-o", "stat=", "-p"] as const;
const PS_ENV_ARGS = ["eww", "-ax", "-o", "pid=,command="] as const;
const LSOF = "/usr/sbin/lsof";
const LSOF_ARGS = ["-a", "-d", "cwd", "-Fpn"] as const;

/** One `pid ppid pgid` line per process; other lines are ignored. */
function parsePs(text: string): OsProcess[] {
  const processes: OsProcess[] = [];
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 3) continue;
    const pid = Number(fields[0]);
    const ppid = Number(fields[1]);
    const pgid = Number(fields[2]);
    const state = fields[3];
    if (state?.startsWith("Z") || state?.startsWith("X")) continue;
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    if (!Number.isInteger(pgid) || pid <= 0 || pgid <= 0) continue;
    processes.push({ pid, ppid, pgid });
  }
  return processes;
}

/** `lsof -Fpn` records: `p<pid>` opens a process, `n<path>` names its cwd. */
function parseLsof(text: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let pid: number | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) {
      const parsed = Number(line.slice(1));
      pid = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
    } else if (line.startsWith("n") && pid !== undefined) {
      cwds.set(pid, line.slice(1));
    }
  }
  return cwds;
}

/** Working directories lsof could read; an unreadable set adds no cwds. */
function cwdTable(primitives: OsPrimitives): Map<number, string> {
  try {
    return parseLsof(primitives.exec(LSOF, LSOF_ARGS));
  } catch {
    return new Map();
  }
}

/**
 * Processes holding any of `paths` open, per `lsof -Fpn -- <paths>`:
 * `p<pid>` opens a process, `n<path>` names an open file. Only entries
 * naming a wanted path are kept; `undefined` when lsof cannot run.
 */
function darwinLockingProcesses(
  primitives: OsPrimitives,
  paths: readonly string[],
): LockingProcess[] | undefined {
  let text: string;
  try {
    text = primitives.exec(LSOF, ["-Fpn", "--", ...paths]);
  } catch {
    return undefined;
  }
  const wanted = new Set(paths);
  const seen = new Set<string>();
  const locking: LockingProcess[] = [];
  let pid: number | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) {
      const parsed = Number(line.slice(1));
      pid = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
    } else if (line.startsWith("n") && pid !== undefined) {
      const filePath = line.slice(1);
      if (!wanted.has(filePath)) continue;
      const key = `${pid}\0${filePath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      locking.push({ pid, lockedPath: filePath });
    }
  }
  return locking;
}

/**
 * Markers `ps eww` prints after each command line. A marker is a single
 * token, so the first `FACTORY_SEAM=` token on a pid's line is its own.
 */
function parsePsSeams(text: string): Map<number, string> {
  const seams = new Map<number, string>();
  const pattern = new RegExp(`(?:^|\\s)${SEAM_ENV}=(\\S+)`);
  for (const line of text.split("\n")) {
    const pid = Number(line.trim().split(/\s+/)[0]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const match = pattern.exec(line);
    if (match?.[1] !== undefined) seams.set(pid, match[1]);
  }
  return seams;
}

/** Markers `ps eww` could read; an unreadable set marks nothing. */
function seamTable(primitives: OsPrimitives): Map<number, string> {
  try {
    return parsePsSeams(primitives.exec(PS, PS_ENV_ARGS));
  } catch {
    return new Map();
  }
}

/** The process table, with cwds joined in when `lsof` reports them. */
function darwinProcessTable(primitives: OsPrimitives): OsProcess[] | undefined {
  let ps: string;
  try {
    ps = primitives.exec(PS, PS_ARGS);
  } catch {
    return undefined;
  }
  const cwds = cwdTable(primitives);
  const seams = seamTable(primitives);
  return parsePs(ps).map((process) => {
    const cwd = cwds.get(process.pid);
    const seam = seams.get(process.pid);
    return {
      ...process,
      ...(cwd === undefined ? {} : { cwd }),
      ...(seam === undefined ? {} : { seam }),
    };
  });
}

/** The sandbox wrapper when the run config names none. */
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const SANDBOX_EXEC_NAME = "sandbox-exec";
const SRT_NAMES = new Set(["srt", "sandbox-runtime"]);
const RESERVED_PROFILE_FLAGS = new Set(["-p", "-f", "-s", "--settings"]);

/** Whether a base wrapper flag already supplies or collides with a profile/settings option. */
function matchesReservedFlag(arg: string): boolean {
  if (RESERVED_PROFILE_FLAGS.has(arg)) return true;
  for (const flag of RESERVED_PROFILE_FLAGS) {
    if (arg.startsWith(`${flag}=`)) return true;
  }
  return false;
}

/**
 * Validates a configured sandbox base on macOS.
 * Only `sandbox-exec` can express a records write-deny with an outcome dir
 * write re-allow inside it; `srt`/`sandbox-runtime` cannot because `denyWrite`
 * always overrides `allowWrite`.
 */
function darwinSandboxBaseProblems(base: SandboxCommand): string[] {
  const binary = base.binary.trim() || SANDBOX_EXEC;
  const basename = path.basename(binary);
  const problems: string[] = [];
  if (SRT_NAMES.has(basename)) {
    problems.push(
      `sandbox binary "${binary}" (${basename}) is unsupported on macOS: srt settings cannot re-allow writes to the outcome directory inside a write-denied records root (denyWrite overrides allowWrite)`,
    );
  } else if (basename !== SANDBOX_EXEC_NAME) {
    problems.push(
      `sandbox binary "${binary}" has unsupported basename "${basename}" on macOS; expected "${SANDBOX_EXEC_NAME}"`,
    );
    return problems;
  }
  for (const arg of base.args) {
    if (matchesReservedFlag(arg)) {
      problems.push(
        `sandbox args must not include "${arg}": the per-turn sandbox profile is supplied automatically`,
      );
    }
  }
  return problems;
}

/**
 * Resolves `resolved` through any existing symlinked ancestor (such as `/tmp`
 * -> `/private/tmp` or `/var` -> `/private/var` on macOS) so Seatbelt `subpath`
 * rules match kernel-canonicalized paths even before subdirs are created.
 * The profile only runs under `sandbox-exec` on macOS; on any other host the
 * filesystem answers for a different path space, so the path stays as written.
 */
function resolveSymlinks(resolved: string): string {
  if (process.platform !== "darwin") return resolved;
  const tail: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return tail.length === 0
        ? real
        : path.posix.join(real, ...tail.reverse());
    } catch {
      const parent = path.posix.dirname(cursor);
      if (parent === cursor) return resolved;
      tail.push(path.posix.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Absolute, duplicate-free turn directories in the profile's POSIX path
 * space. A `sandbox-exec` profile is read on macOS, so host path rules (drive
 * letters, backslash separators) never apply to the paths the run config
 * carries.
 */
function normalizedPosixDirs(dirs: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const dir of dirs) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    unique.add(path.posix.resolve(expandHome(trimmed)));
  }
  return [...unique];
}

/** Both `resolved` and its canonical symlink target when they differ. */
function pathVariants(resolved: string): string[] {
  const real = resolveSymlinks(resolved);
  return real === resolved ? [resolved] : [resolved, real];
}

/** Unique paths including symlink-canonicalized forms, in insertion order. */
function expandedPaths(dirs: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const dir of dirs) {
    for (const variant of pathVariants(dir)) unique.add(variant);
  }
  return [...unique];
}

/**
 * A profile path literal: backslash and double quote are the only
 * metacharacters a filesystem path can carry in the profile syntax.
 */
function profilePath(dir: string): string {
  return `"${dir.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * One `sandbox-exec` profile: read-only everywhere, read-write on the
 * turn's directories. Seatbelt rules are last-match-wins, so the records
 * mask follows the writable allows and the turn's outcome dir inside it
 * is re-allowed after the mask.
 */
function sandboxProfile(
  rwDirs: readonly string[],
  recordsRoot: string,
  outcomeDir: string,
  outcomeInside: boolean,
  grant: boolean,
): string {
  const rules = [
    "(version 1)",
    "(deny default)",
    "(allow process*)", // the wrapped command has to be able to run
    "(allow mach-lookup)", // service lookups every launchd child does
    "(allow file-read-metadata)", // stat on every path it opens
    "(allow network*)", // model APIs stay reachable, as on linux
    '(allow file-read* (subpath "/"))', // the base --ro-bind / equivalent
    ...expandedPaths(rwDirs).map(
      (dir) => `(allow file-write* (subpath ${profilePath(dir)}))`,
    ),
  ];
  if (recordsRoot !== "") {
    const rootPaths = pathVariants(recordsRoot);
    // A granted root stays readable (read-only); either way it is never
    // writable, and the turn's own record dir keeps its write.
    if (!grant) {
      for (const root of rootPaths) {
        rules.push(`(deny file-read* (subpath ${profilePath(root)}))`);
      }
    }
    for (const root of rootPaths) {
      rules.push(`(deny file-write* (subpath ${profilePath(root)}))`);
    }
    if (outcomeInside) {
      for (const outcome of pathVariants(outcomeDir)) {
        rules.push(
          `(allow file-read* file-write* (subpath ${profilePath(outcome)}))`,
        );
      }
    }
  }
  return rules.join("\n");
}

/**
 * The `sandbox-exec` wrapper: harness state dirs, base-command validation,
 * a per-turn inline profile and a spawn spec.
 */
function darwinSandboxApi(): Pick<
  Os,
  "sandboxBaseProblems" | "ensureSandboxDirs" | "turnSandbox" | "sandboxedSpec"
> {
  return {
    sandboxBaseProblems: darwinSandboxBaseProblems,
    ensureSandboxDirs: (dirs) => {
      const resolved = normalizedDirs(dirs);
      for (const dir of resolved) {
        fs.mkdirSync(dir, { recursive: true });
      }
      return resolved;
    },
    turnSandbox: (base: SandboxCommand, turn: TurnSandbox) => {
      const problems = darwinSandboxBaseProblems(base);
      if (problems.length > 0) {
        throw new Error(problems.join("; "));
      }
      const rwDirs = normalizedPosixDirs([
        turn.cwd,
        turn.outcomeDir,
        turn.sessionDir,
        ...turn.extraRw,
      ]);
      // The host temp root is not a config path: it is already absolute in the
      // host's own path space.
      const hostTmp = path.resolve(nodeOs.tmpdir());
      if (!rwDirs.includes(hostTmp)) rwDirs.push(hostTmp);
      const recordsRoot = turn.records.root.trim()
        ? path.posix.resolve(expandHome(turn.records.root))
        : "";
      const outcomeDir = turn.outcomeDir.trim()
        ? path.posix.resolve(expandHome(turn.outcomeDir))
        : "";
      const outcomeRel =
        recordsRoot === "" || outcomeDir === ""
          ? ""
          : path.posix.relative(
              resolveSymlinks(recordsRoot),
              resolveSymlinks(outcomeDir),
            );
      const outcomeInside =
        outcomeRel !== "" &&
        !outcomeRel.startsWith("..") &&
        !path.posix.isAbsolute(outcomeRel);
      return {
        binary: base.binary.trim() || SANDBOX_EXEC,
        args: [
          ...base.args,
          "-p",
          sandboxProfile(
            rwDirs,
            recordsRoot,
            outcomeDir,
            outcomeInside,
            turn.records.grant,
          ),
        ],
      };
    },
    sandboxedSpec: (executable, args, sandbox) => {
      if (!sandbox) return { executable, args: [...args] };
      return {
        executable: sandbox.binary,
        args: [...sandbox.args, "--", executable, ...args],
      };
    },
  };
}

/** The macOS driver over injected primitives. */
export function darwinOs(primitives: OsPrimitives): Os {
  const signal = signalApi(primitives);
  return {
    platform: "darwin",
    processes: () => darwinProcessTable(primitives),
    lockingProcesses: (paths) => darwinLockingProcesses(primitives, paths),
    processStartTime: (pid) => {
      try {
        const start = primitives
          .exec(PS, [...PS_START_ARGS, String(pid)])
          .trim();
        return start === "" ? undefined : start;
      } catch {
        return undefined;
      }
    },
    bootId: () => {
      try {
        const id = primitives
          .exec("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"])
          .trim();
        return id === "" ? undefined : id;
      } catch {
        return undefined;
      }
    },
    ...signal,
    // Signal probe first: only ESRCH proves absence; EPERM or a probe error
    // leaves the pid occupied. A zombie still answers signal 0 but reports a
    // Z stat. Empty or failed ps status proves nothing, so it falls back to
    // the shared signal rule — claims survive an unobservable holder.
    isProcessAlive: (pid) => {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      try {
        primitives.signal(pid, 0);
      } catch (error) {
        if (errorCode(error) === "ESRCH") return false;
      }
      try {
        const stat = primitives.exec(PS, [...PS_STAT_ARGS, String(pid)]).trim();
        if (stat !== "") return !stat.startsWith("Z");
      } catch {
        // Unreadable process status proves nothing; the signal rule decides.
      }
      return signal.isProcessAlive(pid);
    },
    ...priorityApi(primitives),
    ...noJobApi(),
    ...posixSpawnApi(),
    nativeTempRoot: posixTempRoot,
    shellScratchProblems: () => [],
    ...packageBinaryApi(primitives, [""]),
    ...pathApi(),
    ...consoleApi(),
    ...darwinSandboxApi(),
    // macOS has shipped bash at this path since 10.0; the default zsh is not
    // a drop-in for gate commands written for bash.
    shell: (command) => ({ executable: "/bin/bash", args: ["-c", command] }),
  };
}
