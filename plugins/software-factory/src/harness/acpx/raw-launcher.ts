/**
 * Launcher for a raw acpx agent run from a factory-owned acpx home. Invoked
 * as `<bun> raw-launcher.ts <realHome> <executable> [args...]`: restores
 * USERPROFILE to the real user home for the agent, spawns it with inherited
 * stdio, forwards its exit code, and exits 127 with one stderr line when the
 * agent cannot start. Imports node builtins and the command leaf only.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import { windowsProcessCommand } from "../../core/os/windows-command.js";

const [realHomeArg, executableArg, ...args] = process.argv.slice(2);

function failLauncher(message: string, code: number): never {
  fs.writeSync(2, `raw-launcher: ${message.replace(/\s+/g, " ")}\n`);
  process.exit(code);
}

const realHome =
  realHomeArg ?? failLauncher("usage: <realHome> <executable> [args...]", 2);
const executable =
  executableArg ?? failLauncher("usage: <realHome> <executable> [args...]", 2);

// Restore USERPROFILE: the enclosing acpx process ran with USERPROFILE aimed
// at the factory-owned acpx home to read its generated config, and the agent
// itself must get the user's real profile back.
process.env.USERPROFILE = realHome;

function spawnAgent(executablePath: string): ReturnType<typeof spawn> | Error {
  try {
    const command = windowsProcessCommand(
      executablePath,
      args,
      process.env,
      process.cwd(),
    );
    return spawn(command.executable, command.args, {
      stdio: "inherit",
      windowsHide: false,
      detached: false,
      windowsVerbatimArguments: command.windowsVerbatimArguments,
    });
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

const child = spawnAgent(executable);
let finished = false;

function failStart(error: unknown): never {
  if (finished) process.exit(127);
  finished = true;
  const err = error as NodeJS.ErrnoException;
  const message = error instanceof Error ? error.message : String(error);
  const detail =
    err?.code && !message.includes(err.code)
      ? `${err.code}: ${message}`
      : message;
  failLauncher(`cannot start ${executable}: ${detail}`, 127);
}

if (child instanceof Error) {
  failStart(child);
} else {
  child.on("error", (error) => failStart(error));
  child.on("exit", (code, signal) => {
    if (finished) return;
    finished = true;
    process.exit(signal === null ? (code ?? 1) : 1);
  });
}
