import fs from "node:fs";
import path from "node:path";

/**
 * A stub executable the product can spawn on every host. On POSIX it stays a
 * shebang script with the executable bit. On Windows neither a shebang script
 * (`EFTYPE`) nor an absolute `.cmd` (`EINVAL`) is spawnable through
 * `node:child_process`, so the stub is Bun's own `.bin` shim PE plus the
 * `.bunx` metadata its installer writes for every dependency binary: the pair
 * is copied next to a script the shim starts with the running Bun.
 *
 * Returns the path a test configures: the script on POSIX, the `.exe` on
 * Windows. A bare name and an extensionless path resolve to the `.exe` through
 * `PATH`/`CreateProcess`'s `.exe` suffix, which is how `node_modules/.bin/<tool>`
 * keeps working.
 *
 * This module is the single seam for Bun upgrades: `.bunx` is Bun's internal
 * `windows-shim/BinLinkingShim.rs` format with no public writer, so a Bun
 * release that reshapes it changes only this file. Stub writers call
 * `writeStubExecutable` and never carry the format themselves.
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
  const target = path.join(dir, `${base}.stub.ts`);
  const exe = path.join(dir, `${base}.exe`);
  fs.writeFileSync(target, `${script}\n`, "utf8");
  const installed = shim();
  fs.writeFileSync(exe, installed.exe);
  fs.writeFileSync(
    path.join(dir, `${base}.bunx`),
    shimMetadata(
      target,
      `"${process.execPath}" `,
      (installed.flags & 0xfff0) | 0b1100,
    ),
  );
  return exe;
}

/** `bun install`'s shim PE and the flags word its `.bunx` sibling carries. */
interface WindowsShim {
  exe: Buffer;
  flags: number;
}

const BIN = path.join(import.meta.dir, "..", "..", "node_modules", ".bin");

let cached: WindowsShim | undefined;

/**
 * The installed shim binary and metadata version tag. Taking the tag from a
 * `.bunx` Bun itself wrote keeps the hand-written metadata in step with the
 * shim binary instead of pinning Bun's internal format version here.
 */
function shim(): WindowsShim {
  if (cached) return cached;
  const names = fs.existsSync(BIN) ? fs.readdirSync(BIN) : [];
  for (const name of names.filter((entry) => entry.endsWith(".bunx"))) {
    const exe = path.join(BIN, name.replace(/\.bunx$/, ".exe"));
    if (!fs.existsSync(exe)) continue;
    const metadata = fs.readFileSync(path.join(BIN, name));
    const flags = metadata.readUInt16LE(metadata.length - 2);
    cached = { exe: fs.readFileSync(exe), flags };
    return cached;
  }
  throw new Error(
    `no Bun bin shim under ${BIN}; run bun install to create node_modules/.bin`,
  );
}

/**
 * The `.bunx` layout (Bun's `windows-shim/BinLinkingShim.rs`): the target path
 * and a closing quote as UTF-16 units, a NUL, the launcher + its trailing
 * space, the two byte lengths, then the flags word.
 */
function shimMetadata(target: string, launcher: string, flags: number): Buffer {
  const units: number[] = [];
  for (let index = 0; index < target.length; index++) {
    units.push(target.charCodeAt(index));
  }
  units.push(0x22, 0);
  for (let index = 0; index < launcher.length; index++) {
    units.push(launcher.charCodeAt(index));
  }
  for (const length of [target.length * 2, launcher.length * 2]) {
    units.push(length & 0xffff, length >>> 16);
  }
  units.push(flags);
  const buffer = Buffer.alloc(units.length * 2);
  units.forEach((unit, index) => {
    buffer.writeUInt16LE(unit, index * 2);
  });
  return buffer;
}
