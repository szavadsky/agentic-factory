import path from "node:path";
import { refuse } from "./violations.js";
import { harnessName, isTmpPath } from "./hosts.js";

function spawnHint(name: string): string {
  return (
    `tests must not spawn the ${name} harness ` +
    `(use a stub binary under $TMPDIR, or mark the test FACTORY_LIVE=1)`
  );
}

/**
 * Shells a spawn family may wrap a command in, each with its own
 * run-a-command flag. Windows `exec` goes through `cmd.exe`, PowerShell is its
 * own shell: both hide a command line behind an interpreter as `sh -c` does,
 * so the payload is scanned after the flag that introduces it.
 */
const POSIX_SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh"]);
/** POSIX shells take `-c`, alone or bundled (`-lc`). */
const POSIX_C_FLAG = /^-[a-z]*c[a-z]*$/i;

const POWERSHELL_SHELLS = new Set([
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
]);
/**
 * PowerShell runs a command after `-Command` or its `-c` alias only; other
 * dash flags (`-NoProfile`, `-NonInteractive`) precede it.
 */
const POWERSHELL_COMMAND_FLAG = /^-(?:c|command)$/i;

const CMD_SHELLS = new Set(["cmd", "cmd.exe"]);
/** `cmd.exe` takes `/c` or `/k` to run a command line. */
const CMD_SCRIPT_FLAG = /^\/[ck]$/i;

/** The flag that introduces `base`'s command line, when `base` is a shell. */
function shellFlag(base: string): RegExp | undefined {
  if (POSIX_SHELLS.has(base)) return POSIX_C_FLAG;
  if (POWERSHELL_SHELLS.has(base)) return POWERSHELL_COMMAND_FLAG;
  if (CMD_SHELLS.has(base)) return CMD_SCRIPT_FLAG;
  return undefined;
}

/** Refuses a harness token in a shell command line; quoted tmp paths with spaces excepted. */
function scanShellPayload(payload: string, cwd: string): void {
  for (const token of payload.split(/[\s;&|()<>`$"']+/)) {
    if (!token) continue;
    const name = harnessName(token);
    if (name && !isTmpPath(token, cwd)) refuse("spawn", name, spawnHint(name));
  }
}

/** The command line after the shell's run-a-command flag, when it has one. */
function shellPayload(base: string, cmds: string[]): string | undefined {
  const flagPattern = shellFlag(base);
  if (flagPattern === undefined) return undefined;
  for (let i = 1; i < cmds.length; i += 1) {
    const flag = cmds[i];
    if (flag !== undefined && flagPattern.test(flag)) return cmds[i + 1];
  }
  return undefined;
}

/** The on-demand `bunx acpx` route: raw args only, never tokenized. */
function scanBunxArgs(exe: string, cmds: string[], cwd: string): void {
  for (const arg of cmds.slice(1)) {
    if (harnessName(arg) === "acpx" && !isTmpPath(arg, cwd)) {
      refuse("spawn", `${exe} ${arg}`, spawnHint("acpx"));
    }
  }
}

function assertSpawnAllowed(cmds: string[], cwd: string): void {
  const exe = cmds[0];
  if (exe === undefined) return;
  const base = path.basename(exe).toLowerCase();
  const name = harnessName(exe);
  if (name && !isTmpPath(exe, cwd)) {
    refuse("spawn", exe, spawnHint(name));
  }
  if (shellFlag(base) !== undefined) {
    const payload = shellPayload(base, cmds);
    if (payload !== undefined) scanShellPayload(payload, cwd);
    return;
  }
  if (base === "bun" || base === "bunx") scanBunxArgs(exe, cmds, cwd);
}

/** Bun.spawn(cmds, opts) or Bun.spawn({ cmd, cwd, ... }); strings scan as shell. */
function checkBunSpawn(args: unknown[]): void {
  const first = args[0];
  const opts = (args.length > 1 ? args[1] : first) as
    | { cwd?: unknown }
    | undefined;
  const cwd = typeof opts?.cwd === "string" ? opts.cwd : process.cwd();
  if (typeof first === "string") {
    scanShellPayload(first, cwd);
    return;
  }
  let cmds: string[] | undefined;
  if (Array.isArray(first) && first.every((x) => typeof x === "string")) {
    cmds = first as string[];
  } else if (first !== null && typeof first === "object") {
    const cmd = (first as { cmd?: unknown }).cmd;
    if (Array.isArray(cmd) && cmd.every((x) => typeof x === "string")) {
      cmds = cmd as string[];
    }
  }
  if (cmds) assertSpawnAllowed(cmds, cwd);
}

export function installSpawnGuard(): void {
  const bun = Bun as unknown as {
    spawn: (...args: never[]) => unknown;
    spawnSync: (...args: never[]) => unknown;
  };
  const rawSpawn = bun.spawn.bind(Bun);
  const rawSpawnSync = bun.spawnSync.bind(Bun);
  bun.spawn = ((...args: unknown[]) => {
    checkBunSpawn(args);
    return (rawSpawn as (...args: unknown[]) => unknown)(...args);
  }) as typeof bun.spawn;
  bun.spawnSync = ((...args: unknown[]) => {
    checkBunSpawn(args);
    return (rawSpawnSync as (...args: unknown[]) => unknown)(...args);
  }) as typeof bun.spawnSync;
}
