/**
 * Hidden-console wrapper for Windows harness spawns (plan item 28). Invoked
 * as `<bun> console-wrapper.ts <reportPath> <executable> [args...]`:
 * frees any inherited console, allocates a real console and hides it, spawns
 * the harness inheriting stdio and that console, and writes the harness pid,
 * spawn/exit times and exit facts — or its start error — to `reportPath`.
 * Exits with the harness's exit code; no factory imports.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import { dlopen, FFIType } from "bun:ffi";

interface WrapperReport {
  pid?: number;
  spawnedAt?: number;
  endedAt?: number;
  code?: number | null;
  signal?: string | null;
  startError?: string;
}

interface Kernel32 {
  FreeConsole(): number;
  AllocConsole(): number;
  GetConsoleWindow(): bigint | null;
}

interface User32 {
  ShowWindow(hwnd: bigint, command: number): number;
}

/** `SW_HIDE`. */
const SW_HIDE = 0;

/** Allocates a hidden real console for the harness tree to inherit. */
function hideConsole(): void {
  if (process.platform !== "win32") return;
  const kernel32 = dlopen("kernel32.dll", {
    FreeConsole: { args: [], returns: FFIType.i32 },
    AllocConsole: { args: [], returns: FFIType.i32 },
    GetConsoleWindow: { args: [], returns: FFIType.ptr },
  }).symbols as unknown as Kernel32;
  const user32 = dlopen("user32.dll", {
    ShowWindow: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  }).symbols as unknown as User32;
  kernel32.FreeConsole();
  kernel32.AllocConsole();
  const hwnd = kernel32.GetConsoleWindow();
  if (hwnd !== null && hwnd !== 0n) user32.ShowWindow(hwnd, SW_HIDE);
}

function usageFailure(): never {
  process.stderr.write(
    "console-wrapper: usage: <reportPath> <executable> [args...]\n",
  );
  process.exit(2);
}

const [reportArg, executableArg, ...args] = process.argv.slice(2);
const reportPath = reportArg ?? usageFailure();
const executable = executableArg ?? usageFailure();

function writeReport(report: WrapperReport): void {
  try {
    fs.writeFileSync(reportPath, JSON.stringify(report));
  } catch (error) {
    // A seam settlement that survived the kill bound may already have
    // consumed and removed the report directory while this wrapper still
    // runs; nobody will read a late report then, and the harness exit
    // code must still propagate instead of dying on an uncaught ENOENT
    // in the exit handler. Rethrow anything else.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

hideConsole();
const spawnedAt = Date.now();
let finished = false;
// The harness inherits the hidden console allocated above rather than a
// different hidden console, so windowsHide stays false.
const child = spawn(executable, args, {
  stdio: "inherit",
  windowsHide: false,
  detached: false,
});
const harnessPid =
  child.pid !== undefined && child.pid > 0 ? child.pid : undefined;
if (harnessPid !== undefined) writeReport({ pid: harnessPid, spawnedAt });

child.on("error", (error: Error) => {
  if (finished) return;
  finished = true;
  if (harnessPid !== undefined) process.exit(1);
  const code = (error as NodeJS.ErrnoException).code;
  const message =
    code !== undefined && !error.message.includes(code)
      ? `${code}: ${error.message}`
      : error.message;
  writeReport({ startError: message });
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (finished) return;
  finished = true;
  if (harnessPid === undefined) {
    writeReport({
      startError: `spawn ${executable} failed (exit ${code ?? "none"}, signal ${signal ?? "none"})`,
    });
    process.exit(1);
  }
  writeReport({
    pid: harnessPid,
    spawnedAt,
    endedAt: Date.now(),
    code,
    signal,
  });
  process.exit(code ?? 1);
});
