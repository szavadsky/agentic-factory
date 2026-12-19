/**
 * Portable launcher for the artifact YAML language server.
 *
 * It prefers an already-provisioned `yaml-language-server` (on PATH, or the
 * pinned package in a worktree's node_modules, run with Bun so no Node install
 * is needed). When none is provisioned it falls back to `bun x` for the pinned
 * package, with Bun's install cache redirected to a writable directory under
 * the OS temp root. That keeps the launcher working under a read-only home
 * sandbox (bwrap/sandbox-exec bind only turn/state dirs and temp) instead of
 * trying to write into a read-only ~/.bun cache.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { YamlLspLaunch, YamlLspLaunchOptions } from "./types.js";

const BINARY = "yaml-language-server";

function yamlLspExecutableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(
      file,
      process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}

function yamlLspPlainFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function pathExecutable(pathEnv: string): string | undefined {
  const names =
    process.platform === "win32"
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
      fs.readFileSync(path.join(packageDir, "package.json"), "utf8"),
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

/** The writable temp cache Bun's fallback `bun x` uses instead of a read-only home cache. */
function fallbackCacheRoot(tmpDir: string): string {
  const owner =
    typeof process.getuid === "function" ? String(process.getuid()) : "user";
  return path.join(tmpDir, `factory-yaml-lsp-cache-${owner}`);
}

/**
 * Chooses how to launch the YAML server: provisioned executable first, then a
 * pinned local package under Bun, then `bun x` with a writable temp cache.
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

  const cacheRoot = fallbackCacheRoot(options.tmpDir ?? os.tmpdir());
  const bunInstall = path.join(cacheRoot, ".bun");
  const cacheDir = path.join(bunInstall, "install", "cache");
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  return {
    command: bun,
    args: ["x", "--bun", options.spec, ...options.packageArgs],
    env: {
      HOME: cacheRoot,
      USERPROFILE: cacheRoot,
      TMPDIR: cacheRoot,
      TMP: cacheRoot,
      TEMP: cacheRoot,
      BUN_TMPDIR: cacheRoot,
      BUN_INSTALL: bunInstall,
      BUN_INSTALL_CACHE_DIR: cacheDir,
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
