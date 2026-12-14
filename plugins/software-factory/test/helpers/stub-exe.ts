import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Suffix of the script a stub `.exe` runs, written beside it. */
const SCRIPT_SUFFIX = ".stub.mts";

/**
 * A stub executable the product can spawn on every host. On POSIX it stays a
 * shebang script with the executable bit. On Windows neither a shebang script
 * (`EFTYPE`) nor an absolute `.cmd` (`EINVAL`) is spawnable through
 * `node:child_process`, so every stub is the one compiled runner, hard-linked
 * beside its script as `<name>.exe` + `<name>.stub.mts`. The runner imports
 * the script beside it in-process, so argv, stdin, exit code and
 * `process.execPath` (the stub's own path) behave as they did for the
 * per-script compiled stubs: one process, no launcher hop, no metadata pair,
 * and no console window outside the spawner's own stdio.
 *
 * One runner is compiled per Bun version into the temp cache, flipped to the
 * GUI subsystem there before any link is made from it, and published by
 * rename. Runners of other Bun versions are dropped from the cache, as are
 * the per-script exes the pre-runner cache accumulated; a file still in use
 * cannot be removed on Windows and is retried on the next stub write. Each
 * stub then costs a script write and a hard link — a copy only when linking
 * is impossible, e.g. across volumes — instead of a fresh 115 MB compile per
 * distinct script. The `.mts` script keeps the old compile's acceptance of
 * TypeScript syntax. The compile itself runs hidden with piped stdio, racing
 * processes build to pid-unique outputs and losers use the winner's rename.
 *
 * Returns the path a test configures: the script on POSIX, the `.exe` on
 * Windows. A bare name and an extensionless path resolve to the `.exe` through
 * `PATH`/`CreateProcess`'s `.exe` suffix, which is how `node_modules/.bin/<tool>`
 * keeps working.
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
  fs.writeFileSync(
    path.join(dir, `${base}${SCRIPT_SUFFIX}`),
    `${script}\n`,
    "utf8",
  );
  linkOrCopy(stubRunner(), exe);
  return exe;
}

/**
 * The one compiled runner for this Bun version, cached under the temp root
 * and flipped to the GUI subsystem before it is published. Runners of other
 * Bun versions are dropped; a runner still executing under one cannot be
 * removed on Windows and is retried on the next stub write.
 */
function stubRunner(): string {
  const cache = path.join(os.tmpdir(), "factory-stub-cache");
  fs.mkdirSync(cache, { recursive: true });
  const name = `runner-${Bun.version}-${createHash("sha256").update(RUNNER_SOURCE).digest("hex").slice(0, 16)}.exe`;
  const runner = path.join(cache, name);
  if (!fs.existsSync(runner)) compileRunner(cache, runner);
  pruneStaleCache(cache, name);
  return runner;
}

function compileRunner(cache: string, runner: string): void {
  const source = path.join(cache, `.runner-source.${process.pid}.ts`);
  const out = path.join(cache, `.runner-compile.${process.pid}.exe`);
  fs.writeFileSync(source, RUNNER_SOURCE, "utf8");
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
      throw new Error(`bun build --compile failed for stub runner: ${detail}`);
    }
    flipToGuiSubsystem(out);
    try {
      fs.renameSync(out, runner);
    } catch (error) {
      if (!fs.existsSync(runner)) throw error;
    }
  } finally {
    fs.rmSync(source, { force: true });
    fs.rmSync(out, { force: true });
  }
}

function pruneStaleCache(cache: string, keep: string): void {
  for (const entry of fs.readdirSync(cache)) {
    if (entry === keep) continue;
    const staleRunner = /^runner-.*\.exe$/i.test(entry);
    const legacyStub = /^[0-9a-f]{64}\.exe$/i.test(entry);
    if (!staleRunner && !legacyStub) continue;
    try {
      fs.rmSync(path.join(cache, entry), { force: true });
    } catch {
      continue;
    }
  }
}

/**
 * Links the cached runner to the stub path; linkSync cannot replace an
 * existing file, and a hard link cannot cross volumes, so only when linking
 * is impossible does the stub pay a copy.
 */
function linkOrCopy(runner: string, exe: string): void {
  fs.rmSync(exe, { force: true });
  try {
    fs.linkSync(runner, exe);
  } catch {
    fs.copyFileSync(runner, exe);
  }
}

/**
 * The compiled runner's source. It finds `<exe basename>.stub.mts` beside
 * itself (the exe path is the hard link's, so `process.execPath` inside the
 * script is the stub's path), names argv[1] after the stub executable as a
 * compiled stub did, and imports the script in-process so its argv, stdio
 * and exit calls are the runner process's own.
 */
const RUNNER_SOURCE = [
  'import fs from "node:fs";',
  'import path from "node:path";',
  'import { pathToFileURL } from "node:url";',
  "const exe = process.execPath;",
  'const base = path.basename(exe).replace(/\\.exe$/i, "");',
  `const script = path.join(path.dirname(exe), base + "${SCRIPT_SUFFIX}");`,
  "if (!fs.existsSync(script)) {",
  '  console.error("stub runner: no script beside executable: " + script);',
  "  process.exit(127);",
  "}",
  "process.argv[1] = exe;",
  "await import(pathToFileURL(script).href);",
  "",
].join("\n");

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
