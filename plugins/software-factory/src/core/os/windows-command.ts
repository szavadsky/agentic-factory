/**
 * Windows executable resolution and process command construction. Node
 * builtins only: the hidden-console wrapper and raw launcher run standalone
 * and import this module directly. `.exe` spawns keep their argv; `.cmd`/`.bat`
 * scripts run through `cmd.exe /d /s /e:ON /v:OFF /c` with cmd syntax
 * escaping, since Node/Bun reject direct shim spawns and C-runtime quoting is
 * not cmd syntax.
 */

import fs from "node:fs";
import path from "node:path";

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";
const CMD_METACHARS = /[\s"&|<>()^!]/g;
const CMD_CANNOT_CARRY = /[\r\n\0]/;

/** Case-insensitive environment lookup: Windows shells spell it `Path`/`PathExt`. */
export function windowsEnvValue(
  env: NodeJS.ProcessEnv | undefined,
  name: string,
): string | undefined {
  if (env === undefined) return undefined;
  const exact = env[name];
  if (exact !== undefined) return exact;
  const folded = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key.toLowerCase() === folded) return value;
  }
  return undefined;
}

/** True when `file` runs through the command interpreter (`.cmd`/`.bat`). */
export function isCommandFile(file: string): boolean {
  const ext = path.win32.extname(file).toLowerCase();
  return ext === ".cmd" || ext === ".bat";
}

/** Quotes one argument for a Win32 command line (C runtime argv rules). */
export function quoteArg(arg: string): string {
  if (arg.length === 0) return '""';
  if (!/[\s"]/.test(arg)) return arg;
  let out = '"';
  let slashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      slashes += 1;
      continue;
    }
    if (ch === '"') {
      out += `${"\\".repeat(slashes * 2 + 1)}"`;
      slashes = 0;
      continue;
    }
    out += `${"\\".repeat(slashes)}${ch}`;
    slashes = 0;
  }
  return `${out}${"\\".repeat(slashes * 2)}"`;
}

/** Escapes cmd metacharacters for one cmd parse pass. */
function escapeCmd(text: string): string {
  return text.replace(CMD_METACHARS, (ch) => `^${ch}`);
}

/**
 * Carets do not stop percent expansion: cmd expands `%NAME:x=y%` before it
 * reads carets, which can run a second command. `%%cd:~,%` expands to a
 * literal `%` (the `%cd:~,%` part expands to nothing). cmd does not re-scan
 * `%*` text for percents, so one pass is enough.
 */
function escapePercent(text: string): string {
  return text.replace(/%/g, "%%cd:~,%");
}

/**
 * npm and Bun shims forward `%*`, so their arguments are parsed by cmd twice.
 * Escape cmd syntax once per parse pass (twice for arguments; the script path
 * is parsed once when cmd launches it). A line break or NUL cannot be carried
 * by cmd at all, so refuse it before cmd can silently cut the command line.
 */
function cmdArgument(script: string, arg: string): string {
  if (CMD_CANNOT_CARRY.test(arg)) {
    throw new Error(
      `Cannot run ${script} through cmd.exe: an argument contains a line break or NUL, which cmd.exe cannot carry`,
    );
  }
  return escapePercent(escapeCmd(escapeCmd(quoteArg(arg))));
}

function cmdScript(executable: string): string {
  if (CMD_CANNOT_CARRY.test(executable)) {
    throw new Error(
      `Cannot run ${executable} through cmd.exe: its path contains a line break or NUL, which cmd.exe cannot carry`,
    );
  }
  return escapePercent(escapeCmd(quoteArg(executable)));
}

/** Resolves an extensionless or explicit-extension name on PATH. */
function resolveOnPath(
  executable: string,
  ext: string,
  env: NodeJS.ProcessEnv,
  exists: (candidate: string) => boolean,
): { file: string; viaCmd: boolean } | undefined {
  const win = path.win32;
  const pathValue = windowsEnvValue(env, "PATH") ?? "";
  const pathExt = windowsEnvValue(env, "PATHEXT") ?? DEFAULT_PATHEXT;
  const suffixes = ext === "" ? pathExt.split(";").filter(Boolean) : [ext];
  for (const dir of pathValue.split(";").filter(Boolean)) {
    if (ext === "") {
      for (const suffix of suffixes) {
        const candidate = win.join(dir, `${executable}${suffix}`);
        if (exists(candidate)) {
          return { file: candidate, viaCmd: isCommandFile(candidate) };
        }
      }
      const bare = win.join(dir, executable);
      if (exists(bare)) return { file: bare, viaCmd: false };
    } else {
      const candidate = win.join(dir, executable);
      if (exists(candidate)) {
        return { file: candidate, viaCmd: isCommandFile(candidate) };
      }
    }
  }
  return undefined;
}

/**
 * Resolves `executable` the way a Win32 spawn would: a path as given (with
 * `.exe` appended when extensionless and present), else the first `PATHEXT`
 * match on `PATH`. Unresolved names pass through so creation fails `ENOENT`.
 */
export function resolveExecutable(
  executable: string,
  env: NodeJS.ProcessEnv,
  exists: (candidate: string) => boolean = fs.existsSync,
): { file: string; viaCmd: boolean } {
  const ext = path.win32.extname(executable).toLowerCase();
  const hasSeparator = executable.includes("\\") || executable.includes("/");
  if (hasSeparator) {
    if (ext === "" && exists(`${executable}.exe`)) {
      return { file: `${executable}.exe`, viaCmd: false };
    }
    return { file: executable, viaCmd: isCommandFile(executable) };
  }
  return (
    resolveOnPath(executable, ext, env, exists) ?? {
      file: executable,
      viaCmd: isCommandFile(executable),
    }
  );
}

/** What a Windows spawner launches for one executable and argv. */
interface WindowsCommand {
  /** The executable to start (`cmd.exe` for command scripts). */
  executable: string;
  /** Arguments for the spawner (verbatim line tokens for `cmd.exe`). */
  args: string[];
  /** The exact command line for `CreateProcessW`. */
  commandLine: string;
  /** True when `args` must be passed to cmd without the spawner quoting them. */
  windowsVerbatimArguments: boolean;
}

/** Turns an executable and argv into the Windows process command to spawn. */
export function windowsCommand(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): WindowsCommand {
  if (!isCommandFile(executable)) {
    return {
      executable,
      args: [...args],
      commandLine: [executable, ...args].map(quoteArg).join(" "),
      windowsVerbatimArguments: false,
    };
  }
  const comspec = windowsEnvValue(env, "ComSpec") ?? "cmd.exe";
  const script = cmdScript(executable);
  const inner = [
    script,
    ...args.map((arg) => cmdArgument(executable, arg)),
  ].join(" ");
  const flags = ["/d", "/s", "/e:ON", "/v:OFF", "/c"];
  const cmdArgs = [...flags, `"${inner}"`];
  return {
    executable: comspec,
    args: cmdArgs,
    commandLine: `${quoteArg(comspec)} ${flags.join(" ")} "${inner}"`,
    windowsVerbatimArguments: true,
  };
}

/** Resolves the executable and builds its command, refusing a missing script before cmd starts. */
export function windowsProcessCommand(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): WindowsCommand {
  const resolved = resolveExecutable(executable, env);
  if (resolved.viaCmd && !fs.existsSync(resolved.file)) {
    const win32Error = fs.existsSync(path.win32.dirname(resolved.file)) ? 2 : 3;
    const error: NodeJS.ErrnoException = new Error(
      `spawn ${resolved.file} ENOENT (Win32 error ${win32Error}, cwd ${cwd})`,
    );
    error.code = "ENOENT";
    throw error;
  }
  return windowsCommand(resolved.file, args, env);
}
