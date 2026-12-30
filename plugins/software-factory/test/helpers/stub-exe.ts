import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  removeFileSync,
  renameSyncWithRetry,
  retryFsSync,
} from "../../src/core/fs-retry.js";
import { retrySync } from "../../src/core/retry.js";

/** Suffix of the script a stub `.exe` runs, written beside it. */
const SCRIPT_SUFFIX = ".stub.mts";

/**
 * Statement a stub script runs to hang until killed. The interval is what
 * holds the process: a top-level await on a never-settling promise alone
 * leaves the event loop empty, and Bun 1.5 then exits 13.
 */
export const STUB_HANG =
  "await new Promise(() => setInterval(() => {}, 60_000));";

/**
 * A stub executable the product can spawn on every host. On POSIX it stays a
 * shebang script with the executable bit and the absolute Bun interpreter on
 * its shebang line, so a stub named `bun` first on PATH never resolves its
 * interpreter back through itself. On Windows neither a shebang script
 * (`EFTYPE`) nor an absolute `.cmd` (`EINVAL`) is spawnable through
 * `node:child_process`, so every stub is the one compiled runner, hard-linked
 * beside its script as `<name>.exe` + `<name>.stub.mts`. The runner imports
 * the script beside it in-process, so argv, stdin, exit code and
 * `process.execPath` (the stub's own path) behave as they did for the
 * per-script compiled stubs: one process, no launcher hop, no metadata pair,
 * and no console window outside the spawner's own stdio.
 *
 * One runner is compiled per Bun version and runner source hash into the temp
 * cache, flipped to the GUI subsystem there before any link is made from it,
 * and published by atomic rename. Runners of other Bun versions or sources and
 * the per-script exes the pre-runner cache accumulated are pruned after each
 * acquired stub. A running image cannot be unlinked on Windows: pruning skips
 * it and a later write reclaims it; unexpected unlink errors surface. A
 * concurrent writer with another cache key can prune the runner between lookup
 * and link/copy, so acquisition retries a bounded number of times when the
 * runner disappears, leaving the cache bounded to the last writer's runner.
 * Each stub then costs a script write and a hard link — a copy only when
 * linking is impossible, e.g. across volumes — instead of a fresh 115 MB
 * compile per distinct script. The `.mts` script keeps the old compile's
 * acceptance of TypeScript syntax. The compile itself runs hidden with piped
 * stdio; racing processes build to pid-unique outputs and losers use the
 * winner's rename.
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
export interface StubExecutableOptions {
  /** Runner cache root; defaults to `<os.tmpdir()>/factory-stub-cache`. */
  cacheRoot?: string;
  /** Runner cache key; defaults to the Bun version and runner source hash. */
  runnerKey?: string;
}

export function writeStubExecutable(
  dir: string,
  name: string,
  script: string,
  options: StubExecutableOptions = {},
): string {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform !== "win32") {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!${process.execPath}\n${script}\n`, {
      mode: 0o755,
    });
    return file;
  }
  const base = name.replace(/\.(?:[cm]?[jt]sx?|exe)$/i, "");
  const exe = path.join(dir, `${base}.exe`);
  fs.writeFileSync(
    path.join(dir, `${base}${SCRIPT_SUFFIX}`),
    `${script}\n`,
    "utf8",
  );
  const cache = runnerCache(options);
  acquireRunner(cache, exe);
  pruneStaleCache(cache.dir, cache.name);
  return exe;
}

interface RunnerCache {
  dir: string;
  name: string;
  path: string;
}

/** Bounded retries when a concurrent prune removes the runner after lookup. */
const MAX_ACQUIRE_ATTEMPTS = 5;

function runnerCache(options: StubExecutableOptions): RunnerCache {
  const dir = options.cacheRoot ?? path.join(os.tmpdir(), "factory-stub-cache");
  const key =
    options.runnerKey ??
    `${Bun.version}-${createHash("sha256").update(RUNNER_SOURCE).digest("hex").slice(0, 16)}`;
  const name = `runner-${key}.exe`;
  return { dir, name, path: path.join(dir, name) };
}

function ensureRunner(cache: RunnerCache): string {
  fs.mkdirSync(cache.dir, { recursive: true });
  if (!fs.existsSync(cache.path)) compileRunner(cache.dir, cache.path);
  return cache.path;
}

function acquireRunner(cache: RunnerCache, exe: string): void {
  // A sweep can take the cached runner between its compile and its link.
  retrySync(() => linkOrCopy(ensureRunner(cache), exe), {
    attempts: MAX_ACQUIRE_ATTEMPTS,
    transient: (error) => (error as NodeJS.ErrnoException).code === "ENOENT",
    delayMs: () => 0,
  });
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
      renameSyncWithRetry(out, runner);
    } catch (error) {
      if (!fs.existsSync(runner)) throw error;
    }
  } finally {
    removeFileSync(source);
    removeFileSync(out);
  }
}

function pruneStaleCache(cache: string, keep: string): void {
  for (const entry of fs.readdirSync(cache)) {
    if (entry === keep) continue;
    const staleRunner = /^runner-.*\.exe$/i.test(entry);
    const legacyStub = /^[0-9a-f]{64}\.exe$/i.test(entry);
    if (!staleRunner && !legacyStub) continue;
    const file = path.join(cache, entry);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isDirectory()) {
      throw new Error(
        `stub cache prune: expected a file, found a directory: ${file}`,
      );
    }
    try {
      retryFsSync(() => fs.unlinkSync(file));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A concurrent pruner already removed it, or a running image is locked
      // on Windows and stays until a write after it exits. Anything else is a
      // real failure and must surface.
      if (code === "ENOENT" || code === "EPERM" || code === "EBUSY") continue;
      throw error;
    }
  }
}

/**
 * Links the cached runner to the stub path; linkSync cannot replace an
 * existing file, and a hard link cannot cross volumes, so only when linking
 * is impossible does the stub pay a copy. A runner pruned between lookup and
 * use cannot be copied either: the original error lets acquisition retry.
 */
function linkOrCopy(runner: string, exe: string): void {
  removeFile(exe);
  try {
    fs.linkSync(runner, exe);
  } catch (error) {
    if (!fs.existsSync(runner)) throw error;
    fs.copyFileSync(runner, exe);
  }
}

function removeFile(file: string): void {
  try {
    retryFsSync(() => fs.unlinkSync(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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
