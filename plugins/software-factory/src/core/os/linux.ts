/** The Linux driver: the process table is `/proc`; the sandbox wrapper is bwrap. */

import fs from "node:fs";
import nodeOs from "node:os";
import path from "node:path";
import { expandHome } from "../env.js";
import { SEAM_ENV } from "../seam-marker.js";
import {
  consoleApi,
  noJobApi,
  normalizedDirs,
  packageBinaryApi,
  pathApi,
  posixSpawnApi,
  posixTempRoot,
  priorityApi,
  signalApi,
} from "./shared.js";
import type { LockingProcess, Os, OsPrimitives, OsProcess } from "./types.js";

/** The kernel marks a working directory that no longer exists this way. */
const DELETED_SUFFIX = " (deleted)";

/** `stat` is `pid (comm) state ppid pgrp ...`; comm may hold spaces and parens. */
function statFields(
  stat: string,
): { state: string; ppid: number; pgid: number } | undefined {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const state = fields[0];
  if (state === undefined) return undefined;
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  if (!Number.isInteger(ppid) || !Number.isInteger(pgid)) return undefined;
  return { state, ppid, pgid };
}

/** Field 22 of `stat`: start time in clock ticks since boot. */
function statStartTime(stat: string): string | undefined {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const start = fields[19];
  return start !== undefined && /^\d+$/.test(start) ? start : undefined;
}

/** A process's working directory, without the kernel's deleted marker. */
function processCwd(primitives: OsPrimitives, pid: number): string | undefined {
  try {
    const link = primitives.readLink(`/proc/${pid}/cwd`);
    return link.endsWith(DELETED_SUFFIX)
      ? link.slice(0, -DELETED_SUFFIX.length)
      : link;
  } catch {
    return undefined;
  }
}

/** The seam marker in a process's environment; same-user only. */
function processSeam(
  primitives: OsPrimitives,
  pid: number,
): string | undefined {
  try {
    const prefix = `${SEAM_ENV}=`;
    const entry = primitives
      .readText(`/proc/${pid}/environ`)
      .split("\0")
      .find((item) => item.startsWith(prefix));
    return entry === undefined ? undefined : entry.slice(prefix.length);
  } catch {
    return undefined;
  }
}

/** Every process the kernel exposes, or undefined when /proc is unavailable; cwd when that link is readable. */
function linuxProcessTable(primitives: OsPrimitives): OsProcess[] | undefined {
  let entries: string[];
  try {
    entries = primitives.listDir("/proc");
  } catch {
    return undefined;
  }
  const processes: OsProcess[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    let stat: string;
    try {
      stat = primitives.readText(`/proc/${pid}/stat`);
    } catch {
      continue;
    }
    const fields = statFields(stat);
    if (fields === undefined) continue;
    if (fields.state === "Z" || fields.state === "X") continue;
    const process: OsProcess = { pid, ppid: fields.ppid, pgid: fields.pgid };
    const cwd = processCwd(primitives, pid);
    if (cwd !== undefined) process.cwd = cwd;
    const seam = processSeam(primitives, pid);
    if (seam !== undefined) process.seam = seam;
    processes.push(process);
  }
  return processes;
}

/** The wanted paths a process holds open or sits in, deleted suffix stripped and deduplicated. */
function matchedPathsForPid(
  primitives: OsPrimitives,
  pid: number,
  wanted: ReadonlySet<string>,
): string[] {
  let fds: string[];
  try {
    fds = primitives.listDir(`/proc/${pid}/fd`);
  } catch {
    fds = [];
  }
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const fd of fds) {
    let target: string;
    try {
      target = primitives.readLink(`/proc/${pid}/fd/${fd}`);
    } catch {
      continue;
    }
    const stripped = target.endsWith(DELETED_SUFFIX)
      ? target.slice(0, -DELETED_SUFFIX.length)
      : target;
    if (!wanted.has(stripped) || seen.has(stripped)) continue;
    seen.add(stripped);
    matched.push(stripped);
  }
  const cwd = processCwd(primitives, pid);
  if (cwd !== undefined && wanted.has(cwd) && !seen.has(cwd)) {
    seen.add(cwd);
    matched.push(cwd);
  }
  return matched;
}

/**
 * Processes holding any of `paths` open, by matching `/proc/<pid>/fd` symlink
 * targets and the `/proc/<pid>/cwd` symlink target (both without the kernel's
 * deleted marker) against them. Our own process is excluded. Undefined when
 * /proc cannot be listed.
 */
function linuxLockingProcesses(
  primitives: OsPrimitives,
  paths: readonly string[],
): LockingProcess[] | undefined {
  let entries: string[];
  try {
    entries = primitives.listDir("/proc");
  } catch {
    return undefined;
  }
  const wanted = new Set(
    paths.map((path) =>
      path.endsWith(DELETED_SUFFIX)
        ? path.slice(0, -DELETED_SUFFIX.length)
        : path,
    ),
  );
  const locking: LockingProcess[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    for (const lockedPath of matchedPathsForPid(primitives, pid, wanted)) {
      locking.push({ pid, lockedPath });
    }
  }
  return locking;
}

/** The bwrap wrapper: harness state dirs, a per-turn profile and a spawn spec. */
function sandboxApi(): Pick<
  Os,
  "sandboxBaseProblems" | "ensureSandboxDirs" | "turnSandbox" | "sandboxedSpec"
> {
  return {
    sandboxBaseProblems: () => [],
    ensureSandboxDirs: (dirs) => {
      const resolved = normalizedDirs(dirs);
      for (const dir of resolved) {
        fs.mkdirSync(dir, { recursive: true });
      }
      return resolved;
    },
    turnSandbox: (base, turn) => {
      const rwDirs = normalizedDirs([
        turn.cwd,
        turn.outcomeDir,
        turn.sessionDir,
        nodeOs.tmpdir(),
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
      // The mask follows every rw bind, so no ancestor bind re-exposes the root.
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

/** The Linux driver over injected primitives. */
export function linuxOs(primitives: OsPrimitives): Os {
  return {
    platform: "linux",
    processes: () => linuxProcessTable(primitives),
    lockingProcesses: (paths) => linuxLockingProcesses(primitives, paths),
    processStartTime: (pid) => {
      try {
        return statStartTime(primitives.readText(`/proc/${pid}/stat`));
      } catch {
        return undefined;
      }
    },
    bootId: () => {
      try {
        const id = primitives
          .readText("/proc/sys/kernel/random/boot_id")
          .trim();
        return id === "" ? undefined : id;
      } catch {
        return undefined;
      }
    },
    ...signalApi(primitives),
    ...priorityApi(primitives),
    ...noJobApi(),
    ...posixSpawnApi(),
    nativeTempRoot: posixTempRoot,
    shellScratchProblems: () => [],
    ...pathApi(),
    ...packageBinaryApi(primitives, [""]),
    ...consoleApi(),
    ...sandboxApi(),
    shell: (command) => ({ executable: "bash", args: ["-c", command] }),
  };
}
