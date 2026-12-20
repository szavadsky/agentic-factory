/**
 * Portable launcher for the artifact YAML language server.
 *
 * It prefers an already-provisioned `yaml-language-server` (on PATH, or the
 * pinned package in a worktree's node_modules, run with Bun so no Node install
 * is needed). When none is provisioned it falls back to `bun x` for the pinned
 * package, with Bun's install cache redirected to a writable directory under
 * the OS temp root. That keeps the launcher working under a read-only home
 * sandbox (the sandbox wrapper binds only turn/state dirs and temp) instead of
 * trying to write into a read-only ~/.bun cache.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { YamlLspLaunch, YamlLspLaunchOptions } from "./types.js";
import { hostOs } from "../../core/os/index.js";

const BINARY = "yaml-language-server";

/**
 * Runs a synchronous filesystem probe, retrying on transient
 * EPERM/EACCES/EBUSY errors until a 3s deadline, waiting 50ms between
 * attempts. Other (or exhausted) errors are rethrown.
 */
function probeFs<T>(probe: () => T): T {
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      return probe();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable =
        code === "EPERM" || code === "EACCES" || code === "EBUSY";
      if (!retryable || Date.now() >= deadline) throw err;
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      } catch {}
    }
  }
}

function yamlLspExecutableFile(file: string): boolean {
  try {
    return probeFs(() => {
      if (!fs.statSync(file).isFile()) return false;
      fs.accessSync(
        file,
        hostOs().platform === "windows" ? fs.constants.F_OK : fs.constants.X_OK,
      );
      return true;
    });
  } catch {
    return false;
  }
}

function yamlLspPlainFile(file: string): boolean {
  try {
    return probeFs(() => fs.statSync(file).isFile());
  } catch {
    return false;
  }
}

function pathExecutable(pathEnv: string): string | undefined {
  const names =
    hostOs().platform === "windows"
      ? [`${BINARY}.exe`, `${BINARY}.cmd`, `${BINARY}.bat`, BINARY]
      : [BINARY];
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (yamlLspExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function packageVersion(packageDir: string): string | undefined {
  try {
    const parsed = JSON.parse(
      probeFs(() =>
        fs.readFileSync(path.join(packageDir, "package.json"), "utf8"),
      ),
    ) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

/** The pinned version in `name@version`, or undefined when the spec has none. */
function pinnedVersion(spec: string): string | undefined {
  const at = spec.lastIndexOf("@");
  return at > 0 ? spec.slice(at + 1) : undefined;
}

/** A local `node_modules/yaml-language-server` matching the pinned version, from either search root upward. */
function localServer(
  starts: readonly (string | undefined)[],
  version: string | undefined,
): string | undefined {
  for (const start of starts) {
    if (!start) continue;
    let dir = path.resolve(start);
    for (;;) {
      const packageDir = path.join(dir, "node_modules", BINARY);
      const bin = path.join(packageDir, "bin", BINARY);
      if (
        (version === undefined || packageVersion(packageDir) === version) &&
        yamlLspPlainFile(bin)
      ) {
        return bin;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return undefined;
}

/**
 * A fresh, private directory for Bun's fallback `bun x` instead of a
 * read-only home cache. Never reuses an existing path: `mkdtempSync`
 * allocates the directory atomically, so a pre-planted symlink at a
 * predictable name can never be followed. The new directory is verified
 * with `lstatSync` (a real directory, not a symlink, and — on POSIX —
 * owned by the current user), tightened to mode 0700 on POSIX, and given
 * `tmp` and `cache` subdirectories. On any validation failure the new
 * directory is removed and the error is rethrown.
 */
function privateCacheRoot(tmpDir: string): string {
  let dir: string | undefined;
  try {
    dir = fs.mkdtempSync(path.join(tmpDir, "factory-yaml-lsp-"));
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(
        `yaml-server: private cache root ${dir} is not a directory`,
      );
    }
    if (hostOs().platform !== "windows") {
      if (
        typeof process.getuid === "function" &&
        stat.uid !== process.getuid()
      ) {
        throw new Error(
          `yaml-server: private cache root ${dir} is not owned by the current user`,
        );
      }
      fs.chmodSync(dir, 0o700);
    }
    for (const subdir of ["tmp", "cache"] as const) {
      const subdirPath = path.join(dir, subdir);
      fs.mkdirSync(subdirPath, { mode: 0o700 });
      if (hostOs().platform !== "windows") {
        fs.chmodSync(subdirPath, 0o700);
      }
    }
    return dir;
  } catch (err) {
    if (dir !== undefined) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
    throw err;
  }
}

/**
 * Chooses how to launch the YAML server: provisioned executable first, then a
 * pinned local package under Bun, then `bun x` with only cache/temp redirected
 * to a writable temp directory, preserving the original home and registry config.
 */
export function resolveYamlLspLaunch(
  options: YamlLspLaunchOptions,
): YamlLspLaunch {
  const bun = options.bunPath ?? process.execPath;
  const pathEnv = options.pathEnv ?? process.env.PATH ?? "";
  const onPath = pathExecutable(pathEnv);
  if (onPath) return { command: onPath, args: [...options.packageArgs] };

  const local = localServer(
    [options.cwd, options.scriptDir],
    pinnedVersion(options.spec),
  );
  if (local) {
    return { command: bun, args: [local, ...options.packageArgs] };
  }

  const cacheRoot = privateCacheRoot(options.tmpDir ?? os.tmpdir());
  const tmpRoot = path.join(cacheRoot, "tmp");
  const cacheDir = path.join(cacheRoot, "cache");
  return {
    command: bun,
    args: ["x", "--bun", options.spec, ...options.packageArgs],
    env: {
      TMPDIR: tmpRoot,
      TMP: tmpRoot,
      TEMP: tmpRoot,
      BUN_TMPDIR: tmpRoot,
      BUN_INSTALL_CACHE_DIR: cacheDir,
      XDG_CACHE_HOME: cacheDir,
    },
  };
}

function runLauncher(): void {
  const [spec, ...packageArgs] = process.argv.slice(2);
  if (!spec) {
    process.stderr.write(
      "yaml-server: expected a package spec and server arguments\n",
    );
    process.exit(2);
  }
  const launch = resolveYamlLspLaunch({
    spec,
    packageArgs,
    cwd: process.cwd(),
    scriptDir: import.meta.dir,
  });
  if (launch.env?.BUN_TMPDIR) {
    const cacheRoot = path.dirname(launch.env.BUN_TMPDIR);
    process.once("exit", () => {
      try {
        fs.rmSync(cacheRoot, { recursive: true, force: true });
      } catch {}
    });
  }
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([launch.command, ...launch.args], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
      env: launch.env ? { ...process.env, ...launch.env } : undefined,
      windowsHide: true,
    });
  } catch (err) {
    process.stderr.write(
      `yaml-server: failed to start ${launch.command}: ${(err as Error).message}\n`,
    );
    process.exit(1);
  }
  const forward = (signal: NodeJS.Signals): void => {
    try {
      child.kill(signal);
    } catch {}
  };
  process.on("SIGTERM", () => forward("SIGTERM"));
  process.on("SIGINT", () => forward("SIGINT"));
  child.exited.then(
    (code) => process.exit(code ?? 1),
    (err: unknown) => {
      process.stderr.write(`yaml-server: ${String(err)}\n`);
      process.exit(1);
    },
  );
}

if (import.meta.main) runLauncher();
