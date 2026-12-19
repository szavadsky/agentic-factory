/**
 * Hidden-console wrapper for Windows harness spawns (plan item 28). Invoked
 * as `<bun> console-wrapper.ts <reportPath> <executable> [args...]`:
 * spawns the harness on the hidden console it inherits, with stdio
 * inherited, and writes the harness pid, spawn/exit times and exit
 * facts — or its start error — to `reportPath`.
 * Exits with the harness's exit code; no factory imports.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";

interface WrapperReport {
  pid?: number;
  spawnedAt?: number;
  endedAt?: number;
  code?: number | null;
  signal?: string | null;
  startError?: string;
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

const spawnedAt = Date.now();
let finished = false;
// The spawner gives the wrapper a hidden console (CREATE_NO_WINDOW /
// windowsHide). The harness inherits it instead of allocating a new
// console: AllocConsole here would be handed off to Windows Terminal
// as a visible window.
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
