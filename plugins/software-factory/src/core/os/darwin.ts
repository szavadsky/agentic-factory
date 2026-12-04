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
import { normalizedDirs, pathApi, priorityApi, signalApi } from "./shared.js";
import type {
  Os,
  OsPrimitives,
  OsProcess,
  SandboxCommand,
  TurnSandbox,
} from "./types.js";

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

/** The sandbox wrapper when the run config names none. */
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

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
    ...rwDirs.map((dir) => `(allow file-write* (subpath ${profilePath(dir)}))`),
  ];
  if (recordsRoot !== "") {
    // A granted root stays readable (read-only); either way it is never
    // writable, and the turn's own record dir keeps its write.
    if (!grant)
      rules.push(`(deny file-read* (subpath ${profilePath(recordsRoot)}))`);
    rules.push(`(deny file-write* (subpath ${profilePath(recordsRoot)}))`);
    if (outcomeInside) {
      rules.push(
        `(allow file-read* file-write* (subpath ${profilePath(outcomeDir)}))`,
      );
    }
  }
  return rules.join("\n");
}

/**
 * The `sandbox-exec` wrapper: harness state dirs, a per-turn inline
 * profile and a spawn spec. A configured `sandbox-runtime` takes the
 * place of `sandbox-exec` as the wrapper binary.
 */
function darwinSandboxApi(): Pick<
  Os,
  "ensureSandboxDirs" | "turnSandbox" | "sandboxedSpec"
> {
  return {
    ensureSandboxDirs: (dirs) => {
      const resolved = normalizedDirs(dirs);
      for (const dir of resolved) {
        fs.mkdirSync(dir, { recursive: true });
      }
      return resolved;
    },
    turnSandbox: (base: SandboxCommand, turn: TurnSandbox) => {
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
      const outcomeDir = turn.outcomeDir.trim()
        ? path.resolve(expandHome(turn.outcomeDir))
        : "";
      const outcomeRel =
        recordsRoot === "" ? "" : path.relative(recordsRoot, outcomeDir);
      const outcomeInside =
        outcomeRel !== "" &&
        !outcomeRel.startsWith("..") &&
        !path.isAbsolute(outcomeRel);
      return {
        binary: base.binary || SANDBOX_EXEC,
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
    ...darwinSandboxApi(),
    // macOS has shipped bash at this path since 10.0; the default zsh is not
    // a drop-in for gate commands written for bash.
    shell: (command) => ({ executable: "/bin/bash", args: ["-c", command] }),
  };
}
