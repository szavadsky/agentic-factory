/**
 * The host driver and sandbox wrapper. This is the only module that reads `process.platform`;
 * every other module asks `hostOs()`.
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import nodeOs from "node:os";
import { darwinOs } from "./darwin.js";
import { linuxOs } from "./linux.js";
import type { Os, OsPrimitives } from "./types.js";
import { windowsOs } from "./windows.js";

export type { Os, OsPrimitives, SandboxCommand } from "./types.js";

/** Node's fs, `kill(2)` and process spawning as the drivers' primitives. */
const hostPrimitives: OsPrimitives = {
  signal: (pid, signal) => {
    process.kill(pid, signal);
  },
  readText: (path) => fs.readFileSync(path, "utf8"),
  readLink: (path) => fs.readlinkSync(path),
  listDir: (path) => fs.readdirSync(path),
  setPriority: (niceness) => nodeOs.setPriority(0, niceness),
  exists: (path) => fs.existsSync(path),
  now: () => Date.now(),
  exec: (executable, args, options) => {
    const result = spawnSync(executable, [...args], {
      windowsHide: true,
      encoding: "utf8",
      timeout: options?.timeoutMs ?? 5_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    return result.stdout ?? "";
  },
  spawnShellAnchor: (request) => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(request.env)) {
      if (value !== undefined) env[key] = value;
    }
    const child = spawn(request.executable, [...request.args], {
      env,
      windowsHide: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    let alive = true;
    child.once("exit", () => {
      alive = false;
    });
    child.once("error", () => {
      alive = false;
    });
    child.unref();
    for (const handle of child.stdio) {
      const unref = (handle as unknown as { unref?: unknown } | null)?.unref;
      if (typeof unref === "function") unref.call(handle);
    }
    return {
      isAlive: () =>
        alive && child.exitCode === null && child.signalCode === null,
    };
  },
};

/** The driver for `platform`; the supported systems are Linux, macOS and Windows. */
export function createOs(
  platform: NodeJS.Platform,
  primitives: OsPrimitives,
): Os {
  if (platform === "linux") return linuxOs(primitives);
  if (platform === "darwin") return darwinOs(primitives);
  if (platform === "win32") return windowsOs(primitives);
  throw new Error(
    `unsupported platform ${platform}: the factory runs on Linux, macOS and Windows`,
  );
}

let host: Os | undefined;

/** The host driver, built once. */
export function hostOs(): Os {
  host ??= createOs(process.platform, hostPrimitives);
  return host;
}
