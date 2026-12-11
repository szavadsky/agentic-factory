import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * A stub executable the product can spawn on every host. On POSIX it stays a
 * shebang script with the executable bit. On Windows neither a shebang script
 * (`EFTYPE`) nor an absolute `.cmd` (`EINVAL`) is spawnable through
 * `node:child_process`, so the script is compiled with `bun build --compile`
 * into a single self-contained `.exe`: one process, no launcher hop, no
 * metadata pair, so a stub spawn can neither fail between hops (the
 * intermittent `0x800700e8` the old `.bin`-shim pair showed) nor surface a
 * console window outside the spawner's own stdio.
 *
 * Returns the path a test configures: the script on POSIX, the `.exe` on
 * Windows. A bare name and an extensionless path resolve to the `.exe` through
 * `PATH`/`CreateProcess`'s `.exe` suffix, which is how `node_modules/.bin/<tool>`
 * keeps working.
 *
 * Compiled binaries are cached by script hash under the temp root, so each
 * distinct stub compiles once per machine no matter how many tests use it;
 * the compile itself runs hidden with piped stdio. The copied `.exe` is
 * flipped to the GUI subsystem so it never allocates a console window
 * regardless of how a spawner launches it (proven: a console-subsystem child
 * of a console-less parent opens a Terminal window; `windowsHide` and
 * GUI-subsystem both prevent it).
 *
 * This module is the single seam for Bun upgrades: a Bun release that moves
 * the `--compile` flags changes only this file. Stub writers call
 * `writeStubExecutable` and never carry the build themselves.
 */
export function writeStubExecutable(
  dir: string,
  name: string,
  script: string,
): string {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform !== "win32") {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/usr/bin/env bun\n${script}\n`, { mode: 0o755 });
    return file;
  }
  const base = name.replace(/\.(?:[cm]?[jt]sx?|exe)$/i, "");
  const exe = path.join(dir, `${base}.exe`);
  fs.copyFileSync(compiledStub(script), exe);
  flipToGuiSubsystem(exe);
  return exe;
}

/**
 * The compiled binary for one stub script, shared by hash across tests.
 * Concurrent first compiles race on an atomic rename; losers use the winner.
 */
function compiledStub(script: string): string {
  const hash = createHash("sha256").update(script, "utf8").digest("hex");
  const cache = path.join(os.tmpdir(), "factory-stub-cache");
  fs.mkdirSync(cache, { recursive: true });
  const cached = path.join(cache, `${hash}.exe`);
  if (fs.existsSync(cached)) return cached;
  const source = path.join(cache, `${hash}.ts`);
  fs.writeFileSync(source, `${script}\n`, "utf8");
  const out = path.join(cache, `${hash}.${process.pid}.exe`);
  const built = spawnSync(
    process.execPath,
    ["build", "--compile", source, "--outfile", out],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  try {
    if (built.status !== 0 || !fs.existsSync(out)) {
      const detail = built.error
        ? String(built.error)
        : (built.stderr?.toString() ?? "").trim() || `exit ${built.status}`;
      throw new Error(`bun build --compile failed for test stub: ${detail}`);
    }
    try {
      fs.renameSync(out, cached);
    } catch (error) {
      if (!fs.existsSync(cached)) throw error;
    }
    return cached;
  } finally {
    fs.rmSync(source, { force: true });
    fs.rmSync(out, { force: true });
  }
}

/**
 * Flip a PE executable's subsystem from console (3) to GUI (2).
 * PE32+ optional-header subsystem field, 3=CUI -> 2=GUI; piped/inherited
 * stdio unaffected.
 */
function flipToGuiSubsystem(exe: string): void {
  const fd = fs.openSync(exe, "r+");
  try {
    const peOffsetBuf = Buffer.alloc(4);
    fs.readSync(fd, peOffsetBuf, 0, 4, 0x3c);
    const pe = peOffsetBuf.readUInt32LE(0);
    const magicBuf = Buffer.alloc(2);
    fs.readSync(fd, magicBuf, 0, 2, pe + 24);
    if (magicBuf.readUInt16LE(0) !== 0x20b) {
      throw new Error("not a PE32+ executable");
    }
    const subsystemBuf = Buffer.alloc(2);
    subsystemBuf.writeUInt16LE(2, 0);
    fs.writeSync(fd, subsystemBuf, 0, 2, pe + 24 + 68);
  } finally {
    fs.closeSync(fd);
  }
}
