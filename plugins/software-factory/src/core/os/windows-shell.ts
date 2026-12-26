/**
 * Git for Windows shell resolution: the real `usr/bin/sh.exe` behind a
 * `sh.exe` or `git.exe` on PATH, with the install's arch and usr/bin PATH
 * additions. Node builtins only; `windows.ts` re-exports this seam.
 */

import path from "node:path";
import type { ResolvedWindowsShell } from "./types.js";

/** The real shell under `root`, with its arch and usr/bin PATH additions. */
function windowsShellAtRoot(
  root: string,
  exists: (candidate: string) => boolean,
): ResolvedWindowsShell | undefined {
  const win = path.win32;
  const executable = win.join(root, "usr", "bin", "sh.exe");
  if (!exists(executable)) return undefined;
  const usrBin = win.join(root, "usr", "bin");
  const archBin = [
    win.join(root, "ucrt64", "bin"),
    win.join(root, "mingw64", "bin"),
  ].find((candidate) => exists(candidate));
  return {
    executable,
    pathAdditions: archBin === undefined ? [usrBin] : [archBin, usrBin],
  };
}

/** The Git install root a PATH entry names in a shell, cmd or mingw layout. */
function windowsRootOf(entry: string): string | undefined {
  const win = path.win32;
  const segments = entry.split(/[\\/]+/).filter((part) => part !== "");
  const last = (segments.at(-1) ?? "").toLowerCase();
  const secondLast = (segments.at(-2) ?? "").toLowerCase();
  if (last === "bin" && secondLast === "usr") {
    return win.dirname(win.dirname(entry));
  }
  if (last === "bin" && secondLast === "mingw64") {
    return win.dirname(win.dirname(entry));
  }
  if (last === "bin" || last === "cmd") return win.dirname(entry);
  return undefined;
}

/** The install root a `git.exe` PATH entry names (`cmd`, `bin` or `mingw64/bin`). */
function windowsGitRootOf(entry: string): string | undefined {
  const win = path.win32;
  const segments = entry.split(/[\\/]+/).filter((part) => part !== "");
  const last = (segments.at(-1) ?? "").toLowerCase();
  const secondLast = (segments.at(-2) ?? "").toLowerCase();
  if (last === "cmd") return win.dirname(entry);
  if (last === "bin" && secondLast === "mingw64") {
    return win.dirname(win.dirname(entry));
  }
  if (last === "bin") return win.dirname(entry);
  return undefined;
}

/**
 * The real `usr/bin/sh.exe` behind a `sh.exe` found on PATH: the `bin/sh.exe`
 * launcher's pid is not the shell that runs the command, so gate commands
 * must spawn the real shell (directly, when PATH already holds `usr/bin`).
 * A default Git for Windows install puts only its `cmd` directory on PATH,
 * so when no entry holds `sh.exe`, derive the install root from a `git.exe`
 * on PATH (`cmd`, `bin` or `mingw64/bin`). `pathAdditions` puts the install's
 * arch bin (if present) and `usr/bin` first, so tools the shell launches
 * resolve to Git's own.
 */
export function resolveWindowsShell(
  pathValue: string | undefined,
  exists: (candidate: string) => boolean,
): ResolvedWindowsShell | undefined {
  if (pathValue === undefined) return undefined;
  const win = path.win32;
  const entries: string[] = [];
  for (const rawEntry of pathValue.split(";")) {
    const entry = rawEntry.trim().replace(/^"|"$/g, "").trim();
    if (entry !== "") entries.push(entry);
  }
  for (const entry of entries) {
    if (!exists(win.join(entry, "sh.exe"))) continue;
    const root = windowsRootOf(entry);
    if (root === undefined) continue;
    const shell = windowsShellAtRoot(root, exists);
    if (shell !== undefined) return shell;
  }
  for (const entry of entries) {
    if (!exists(win.join(entry, "git.exe"))) continue;
    const root = windowsGitRootOf(entry);
    if (root === undefined) continue;
    const shell = windowsShellAtRoot(root, exists);
    if (shell !== undefined) return shell;
  }
  return undefined;
}
