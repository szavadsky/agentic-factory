import realNames from "../../../config/real-names.json";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostOs } from "../../../src/core/os/index.js";

/** Harness executables no default test may spawn, by exact basename. */
export const HARNESS_BINARIES: ReadonlySet<string> = new Set([
  ...realNames.harnesses,
  "acpx",
]);

/** A platform executable suffix a spawn family resolves by name. */
const EXECUTABLE_SUFFIX = /\.(?:exe|cmd|bat|com)$/i;

/** True for localhost, 127/8 and ::1 (brackets, case and trailing dot tolerated). */
export function isLoopbackHostname(hostname: string): boolean {
  let host = hostname.trim().toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  if (
    host === "localhost" ||
    host === "::1" ||
    host === "::" ||
    host === "0.0.0.0"
  ) {
    return true;
  }
  const parts = host.split(".");
  return (
    parts.length >= 2 &&
    parts[0] === "127" &&
    parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
  );
}

/**
 * The base name of a path or bare token, with any executable suffix dropped.
 * On Windows a bare `acpx` resolves to `acpx.exe` through `PATH`.
 */
export function executableBase(token: string): string {
  return path.basename(token).replace(EXECUTABLE_SUFFIX, "");
}

/**
 * The harness binary a path or bare token names, by exact basename, if any.
 * An executable suffix is dropped: on Windows a bare `acpx` resolves to
 * `acpx.exe` through `PATH`.
 */
export function harnessName(token: string): string | undefined {
  const name = executableBase(token);
  return HARNESS_BINARIES.has(name) ? name : undefined;
}

/**
 * Tmp roots stubs may live under: the inherited temp dirs, plus the host's
 * native temp root that test/helpers/tmp.ts falls back to when TMPDIR sits
 * inside a checkout (a gate's `.cache/gate`); tmp-repo falls back to /tmp.
 */
const tmpRoots: string[] = [
  ...new Set(
    [
      os.tmpdir(),
      process.env.TMPDIR,
      process.env.TMP,
      process.env.TEMP,
      hostOs().nativeTempRoot(),
      "/tmp",
    ]
      .filter((d): d is string => !!d)
      .map((d) => {
        try {
          return fs.realpathSync(d);
        } catch {
          return path.resolve(d);
        }
      }),
  ),
];

/**
 * True when a path-carrying token resolves under a tmp root. A bare token
 * names a PATH binary; Windows paths carry `\` where POSIX ones carry `/`.
 */
export function isTmpPath(file: string, cwd: string): boolean {
  if (!file.includes("/") && !file.includes("\\")) return false;
  const resolved = path.resolve(cwd, file);
  return tmpRoots.some(
    (root) => resolved === root || resolved.startsWith(`${root}${path.sep}`),
  );
}
