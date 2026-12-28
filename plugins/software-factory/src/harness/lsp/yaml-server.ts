/**
 * Portable launcher for the artifact YAML language server.
 *
 * It prefers an already-provisioned `yaml-language-server` (on PATH, or the
 * pinned package in a worktree's node_modules, run with Bun so no Node install
 * is needed). When none is provisioned it falls back to `bun x` for the pinned
 * package in the inherited environment.
 */
import fs from "node:fs";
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
 * Chooses how to launch the YAML server: provisioned executable first, then a
 * pinned local package under Bun, then `bun x` in the inherited environment.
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

  return {
    command: bun,
    args: ["x", "--bun", options.spec, ...options.packageArgs],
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
