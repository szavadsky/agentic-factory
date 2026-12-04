/**
 * The macOS driver: process state and seam markers come from `ps`, and
 * working directories from `lsof`, since there is no `/proc`.
 */

import { SEAM_ENV } from "../seam-marker.js";
import { pathApi, priorityApi, signalApi } from "./shared.js";
import type { Os, OsPrimitives, OsProcess } from "./types.js";

const PS = "/bin/ps";
const PS_ARGS = ["-axo", "pid=,ppid=,pgid="] as const;
const PS_START_ARGS = ["-o", "lstart=", "-p"] as const;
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
function darwinProcessTable(primitives: OsPrimitives): OsProcess[] {
  let ps: string;
  try {
    ps = primitives.exec(PS, PS_ARGS);
  } catch {
    return [];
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

/** A configured sandbox must fail loudly, not run unconfined. */
function sandboxNotImplemented(): never {
  throw new Error(
    "the macOS sandbox wrapper is not implemented (sandbox-os-seam-darwin); run without a configured sandbox",
  );
}

/** The macOS driver over injected primitives. */
export function darwinOs(primitives: OsPrimitives): Os {
  return {
    processes: () => darwinProcessTable(primitives),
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
    ...signalApi(primitives),
    ...priorityApi(primitives),
    ...pathApi(),
    ensureSandboxDirs: sandboxNotImplemented,
    turnSandbox: sandboxNotImplemented,
    sandboxedSpec: (executable, args, sandbox) => {
      if (!sandbox) return { executable, args: [...args] };
      return sandboxNotImplemented();
    },
    // macOS has shipped bash at this path since 10.0; the default zsh is not
    // a drop-in for gate commands written for bash.
    shell: (command) => ({ executable: "/bin/bash", args: ["-c", command] }),
  };
}
