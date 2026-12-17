/**
 * The Windows spawn surface helpers: Win32 command-line quoting, the UTF-16
 * environment block, executable resolution, and the spawned-process view
 * over a native suspended spawn.
 */

import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { SpawnedProcess } from "./types.js";

/** `ERROR_FILE_NOT_FOUND`. */
const ERROR_FILE_NOT_FOUND = 2;
/** `ERROR_BAD_EXE_FORMAT`. */
const ERROR_BAD_EXE_FORMAT = 193;

/** Quotes one argument for a Win32 command line. */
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

/** The double-null-terminated UTF-16 environment block `CreateProcessW` wants. */
export function environmentBlock(env: NodeJS.ProcessEnv): Buffer {
  const entries = Object.entries(env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  );
  entries.sort((a, b) =>
    a[0].toLowerCase() < b[0].toLowerCase()
      ? -1
      : a[0].toLowerCase() > b[0].toLowerCase()
        ? 1
        : 0,
  );
  const text = `${entries.map(([name, value]) => `${name}=${value}\0`).join("")}\0`;
  return Buffer.from(text, "utf16le");
}

/** True when `file` runs through the command interpreter (`.cmd`/`.bat`). */
function isCommandFile(file: string): boolean {
  const ext = path.win32.extname(file).toLowerCase();
  return ext === ".cmd" || ext === ".bat";
}

/**
 * Resolves `executable` the way a Win32 spawn would: a path as given (with
 * `.exe` appended when extensionless and present), else the first `PATHEXT`
 * match on `PATH`. Unresolved names pass through so creation fails `ENOENT`.
 */
export function resolveExecutable(
  executable: string,
  env: NodeJS.ProcessEnv,
): { file: string; viaCmd: boolean } {
  const hasSeparator = executable.includes("\\") || executable.includes("/");
  const ext = path.win32.extname(executable).toLowerCase();
  if (hasSeparator) {
    if (ext === "" && fs.existsSync(`${executable}.exe`)) {
      return { file: `${executable}.exe`, viaCmd: false };
    }
    return { file: executable, viaCmd: isCommandFile(executable) };
  }
  const suffixes =
    ext === ""
      ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
      : [ext];
  for (const dir of (env.PATH ?? "").split(";").filter(Boolean)) {
    for (const suffix of suffixes) {
      const candidate = path.win32.join(dir, `${executable}${suffix}`);
      if (fs.existsSync(candidate)) {
        return { file: candidate, viaCmd: isCommandFile(candidate) };
      }
    }
    if (ext === "") {
      const bare = path.win32.join(dir, executable);
      if (fs.existsSync(bare)) return { file: bare, viaCmd: false };
    }
  }
  return { file: executable, viaCmd: isCommandFile(executable) };
}

/** The spawn failure for a Win32 error, in Node's `spawn <exe> <code>` shape. */
export function spawnFailure(executable: string, win32Error: number): Error {
  const code =
    win32Error === ERROR_FILE_NOT_FOUND
      ? "ENOENT"
      : win32Error === ERROR_BAD_EXE_FORMAT
        ? "EFTYPE"
        : `EACCES`;
  const error = new Error(
    `spawn ${executable} ${code} (Win32 error ${win32Error})`,
  ) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

type ExitListener = (
  code: number | null,
  signal: NodeJS.Signals | null,
) => void;
type ErrorListener = (error: Error) => void;

/** A native suspended spawn viewed through `SpawnedProcess`. */
export class NativeSpawnedProcess implements SpawnedProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  private readonly events = new EventEmitter();

  constructor(
    readonly pid: number,
    private readonly terminateProcess: () => boolean,
  ) {}

  on(event: "exit" | "close", listener: ExitListener): void;
  on(event: "error", listener: ErrorListener): void;
  on(
    event: "exit" | "close" | "error",
    listener: ExitListener | ErrorListener,
  ): void {
    this.events.on(event, listener as never);
  }

  once(event: "exit" | "close", listener: ExitListener): void;
  once(event: "error", listener: ErrorListener): void;
  once(
    event: "exit" | "close" | "error",
    listener: ExitListener | ErrorListener,
  ): void {
    this.events.once(event, listener as never);
  }

  kill(): boolean {
    return this.terminateProcess();
  }

  /** Reports the process exit; called by the spawn wiring. */
  notifyExit(code: number): void {
    this.events.emit("exit", code, null);
  }

  /** Reports exit plus stdio close; called by the spawn wiring. */
  notifyClose(code: number): void {
    this.events.emit("close", code, null);
  }

  /** Reports a spawn-level failure; called by the spawn wiring, once. */
  notifyError(error: Error): void {
    this.events.emit("error", error);
  }
}
