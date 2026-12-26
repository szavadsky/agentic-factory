/**
 * The Windows spawn surface helpers: Win32 command-line quoting, the UTF-16
 * environment block, executable resolution, and the spawned-process view
 * over a native suspended spawn.
 */

import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { SpawnedProcess } from "./types.js";

export { resolveExecutable } from "./windows-command.js";

/** `ERROR_FILE_NOT_FOUND`. */
const ERROR_FILE_NOT_FOUND = 2;
/** `ERROR_PATH_NOT_FOUND`. */
const ERROR_PATH_NOT_FOUND = 3;
/** `ERROR_BAD_EXE_FORMAT`. */
const ERROR_BAD_EXE_FORMAT = 193;
/** `ERROR_FILENAME_EXCED_RANGE`: command line or path exceeds the Win32 limit. */
const ERROR_FILENAME_EXCED_RANGE = 206;
/** `ERROR_DIRECTORY`: the working directory does not exist. */
const ERROR_DIRECTORY = 267;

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

/** The spawn failure for a Win32 error, in Node's `spawn <exe> <code>` shape. */
export function spawnFailure(
  executable: string,
  win32Error: number,
  cwd?: string,
): NodeJS.ErrnoException {
  const code =
    win32Error === ERROR_FILE_NOT_FOUND ||
    win32Error === ERROR_PATH_NOT_FOUND ||
    win32Error === ERROR_DIRECTORY
      ? "ENOENT"
      : win32Error === ERROR_BAD_EXE_FORMAT
        ? "EFTYPE"
        : win32Error === ERROR_FILENAME_EXCED_RANGE
          ? "ENAMETOOLONG"
          : "EACCES";
  const location = cwd === undefined ? "" : `, cwd ${cwd}`;
  const error: NodeJS.ErrnoException = new Error(
    `spawn ${executable} ${code} (Win32 error ${win32Error}${location})`,
  );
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
