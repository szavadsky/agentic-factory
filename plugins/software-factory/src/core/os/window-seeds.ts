/**
 * The observer's seed spawns: a short-lived child that allocates its own
 * console, frees any inherited one first (the spike's wrapper shape), and
 * either shows it and holds until the hook has seen it — Windows Terminal
 * delegation makes the surface visible a few hundred ms after allocation —
 * or leaves it hidden. Plus the `wt.exe` invocations that open tabs. The
 * seed child is written to a temp dir on first use (the caller owns its
 * cleanup) and reports its pid and hwnd as one JSON line before holding.
 */

import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { SeededConsole } from "./window-observer-types.js";

/** A seed child may cold-start a runtime; past this it is a failed seed. */
export const SEED_TIMEOUT_MS = 15_000;
/** A shown seed stays up this long after its window becomes visible, so the hook cannot miss it. */
export const SHOW_HOLD_MS = 250;
/** Delegation surfaces a shown console only after the allocation returns. */
const SHOW_VISIBLE_TIMEOUT_MS = 3_000;

/**
 * The seed child script. `console` allocates a console, shows it, waits for
 * the delegation surface to become visible, then holds; `hidden` allocates
 * one and never shows it. Both report pid and hwnd first.
 */
const SEED_SCRIPT = [
  'import { dlopen, FFIType } from "bun:ffi";',
  'import fs from "node:fs";',
  'const mode = process.argv[2] ?? "hidden";',
  "const holdMs = Number(process.argv[3] ?? 0);",
  'function report(hwnd) { fs.writeSync(1, JSON.stringify({ pid: process.pid, hwnd: hwnd ? "0x" + BigInt(hwnd).toString(16) : null }) + "\\n"); }',
  'const k = dlopen("kernel32.dll", {',
  "  FreeConsole: { args: [], returns: FFIType.i32 },",
  "  AllocConsole: { args: [], returns: FFIType.i32 },",
  "  GetConsoleWindow: { args: [], returns: FFIType.ptr },",
  "}).symbols;",
  'const u = dlopen("user32.dll", {',
  "  ShowWindow: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },",
  "  IsWindowVisible: { args: [FFIType.ptr], returns: FFIType.i32 },",
  "}).symbols;",
  "k.FreeConsole();",
  "k.AllocConsole();",
  "const hwnd = k.GetConsoleWindow();",
  'if (mode === "console") u.ShowWindow(hwnd, 5); else u.ShowWindow(hwnd, 0);',
  "report(hwnd);",
  'if (mode === "console") {',
  `  const deadline = Date.now() + ${SHOW_VISIBLE_TIMEOUT_MS};`,
  "  while (Date.now() < deadline && u.IsWindowVisible(hwnd) === 0) await Bun.sleep(10);",
  "}",
  "if (holdMs > 0) await Bun.sleep(holdMs);",
  "process.exit(0);",
  "",
].join("\n");

/** Writes the seed script into `dir` and returns its path. */
export function writeSeedScript(dir: string): string {
  const script = path.join(dir, "seed.ts");
  fs.writeFileSync(script, SEED_SCRIPT, "utf8");
  return script;
}

/** Runs one seed child to exit, collecting its single JSON report line. */
export function runSeedChild(
  execPath: string,
  script: string,
  args: readonly string[],
  windowsHide: boolean,
): Promise<SeededConsole> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(execPath, [script, ...args], {
      windowsHide,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(`seed ${args[0] ?? ""} timed out after ${SEED_TIMEOUT_MS}ms`),
      );
    }, SEED_TIMEOUT_MS);
    child.stdout?.on("data", (d: Buffer) => {
      out += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      err += d.toString("utf8");
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      const line = out.trim().split("\n").filter(Boolean).at(-1);
      if (line === undefined) {
        reject(
          new Error(
            `seed ${args[0] ?? ""} reported nothing (exit ${code}, stderr: ${err.trim()})`,
          ),
        );
        return;
      }
      try {
        const parsed = JSON.parse(line) as { pid: number; hwnd: string | null };
        if (parsed.hwnd === null) throw new Error("no window");
        resolve({ pid: parsed.pid, hwnd: parsed.hwnd });
      } catch (e) {
        reject(
          new Error(
            `seed ${args[0] ?? ""} report unreadable: ${e instanceof Error ? e.message : String(e)}`,
          ),
        );
      }
    });
  });
}

let wtCache: string | undefined;

/** `wt.exe` under WindowsApps when present, else the PATH name (whose spawn error proves absence). */
export function wtExecutable(): string {
  if (wtCache !== undefined) return wtCache;
  const local = process.env.LOCALAPPDATA;
  const candidate = local
    ? path.join(local, "Microsoft", "WindowsApps", "wt.exe")
    : undefined;
  wtCache =
    candidate !== undefined && fs.existsSync(candidate) ? candidate : "wt.exe";
  return wtCache;
}

/** Runs `wt.exe` to its (fast) handoff exit; a spawn error names the missing Terminal. */
export function runWtCommand(args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(wtExecutable(), [...args], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let err = "";
    child.stderr?.on("data", (d: Buffer) => {
      err += d.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`wt ${args.join(" ")} timed out`));
    }, SEED_TIMEOUT_MS);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else
        reject(new Error(`wt ${args.join(" ")} exited ${code}: ${err.trim()}`));
    });
  });
}
