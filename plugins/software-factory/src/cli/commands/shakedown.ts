/**
 * `bootstrap/shakedown/*.sh`'s body: create the green toy `kv` repository and
 * launch the shakedown goal from the pinned factory build.
 *
 * Runtime imports add the logger's loglevel sink to node builtins and the
 * sibling helpers; everything else resolves locally.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { logger } from "../../core/logger.js";
import { runSync } from "./promote.js";
import type { ShakedownMakeRepoOptions, ShakedownRunOptions } from "./types.js";

export type { ShakedownMakeRepoOptions, ShakedownRunOptions } from "./types.js";

/** A hard shakedown failure; the entry maps it to this exit code. */
export class ShakedownError extends Error {
  constructor(
    message: string,
    public readonly exitCode: number,
  ) {
    super(message);
    this.name = "ShakedownError";
  }
}

/** Local timestamp in the shell's `%Y%m%dT%H%M%S` shape. */
function stampNow(date: Date = new Date()): string {
  const two = (n: number): string => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}` +
    `T${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`
  );
}

const KV_PACKAGE_JSON = `${JSON.stringify(
  {
    name: "kv",
    private: true,
    type: "module",
    scripts: { test: "bun test", typecheck: "tsc --noEmit" },
    devDependencies: { "@types/bun": "^1.2.0", typescript: "^5.8.0" },
  },
  null,
  2,
)}\n`;

const KV_TSCONFIG = `${JSON.stringify(
  {
    compilerOptions: {
      target: "ESNext",
      module: "Preserve",
      moduleResolution: "bundler",
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: ["bun"],
    },
    include: ["src", "test"],
  },
  null,
  2,
)}\n`;

const KV_VERSION_TEST = [
  'import { expect, test } from "bun:test"',
  'import { version } from "../src/version"',
  "",
  'test("version is semver", () => {',
  "  expect(version).toMatch(/^\\d+\\.\\d+\\.\\d+$/)",
  "})",
  "",
].join("\n");

function mustRun(
  cmd: string,
  args: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; inherit?: boolean },
): void {
  if (opts.inherit) {
    const res = spawnSync(cmd, [...args], {
      windowsHide: true,
      cwd: opts.cwd,
      env: opts.env,
      stdio: "inherit",
    });
    if (res.error) throw new ShakedownError(res.error.message, 127);
    if (res.status !== 0) {
      const code = res.status ?? 1;
      throw new ShakedownError(`${cmd} failed with exit ${code}`, code);
    }
    return;
  }
  const res = runSync(cmd, args, { cwd: opts.cwd, env: opts.env });
  if (res.code !== 0) {
    if (res.stdout) logger.error(res.stdout.trimEnd());
    if (res.stderr) logger.error(res.stderr.trimEnd());
    throw new ShakedownError(`${cmd} failed with exit ${res.code}`, res.code);
  }
}

/**
 * Creates the shakedown target: an empty, green Bun/TypeScript repository for
 * the toy `kv` goal, failing loudly if `dest` already exists or setup fails.
 */
export function makeShakedownRepo(opts: ShakedownMakeRepoOptions): string {
  const dest = opts.dest;
  if (!dest) throw new ShakedownError("usage: make-repo.sh <dest-dir>", 1);
  if (fs.existsSync(dest)) {
    throw new ShakedownError(`refusing to overwrite ${dest}`, 1);
  }
  const env = opts.env ?? process.env;
  fs.mkdirSync(path.join(dest, "src"), { recursive: true });
  fs.mkdirSync(path.join(dest, "test"), { recursive: true });

  mustRun("git", ["init", "-q", "-b", "main"], { cwd: dest, env });
  fs.writeFileSync(path.join(dest, "package.json"), KV_PACKAGE_JSON, "utf8");
  fs.writeFileSync(path.join(dest, "tsconfig.json"), KV_TSCONFIG, "utf8");
  fs.writeFileSync(path.join(dest, ".gitignore"), "node_modules/\n", "utf8");
  fs.writeFileSync(path.join(dest, "README.md"), "# kv\n", "utf8");
  fs.writeFileSync(
    path.join(dest, "src", "version.ts"),
    'export const version = "0.0.0"\n',
    "utf8",
  );
  fs.writeFileSync(
    path.join(dest, "test", "version.test.ts"),
    KV_VERSION_TEST,
    "utf8",
  );

  mustRun("bun", ["install", "--silent"], { cwd: dest, env });
  mustRun("bun", ["test"], { cwd: dest, env });
  mustRun("bun", ["run", "typecheck"], { cwd: dest, env });
  mustRun("git", ["add", "-A"], { cwd: dest, env });
  mustRun(
    "git",
    [
      "-c",
      "user.name=shakedown",
      "-c",
      "user.email=shakedown@localhost",
      "commit",
      "-q",
      "-m",
      "empty green project",
    ],
    { cwd: dest, env },
  );
  return dest;
}

/**
 * Launches the toy `kv` shakedown goal against the pinned build, printing the
 * target, resolved pin, and run exit code, and returning the run's exit code.
 */
export function runShakedown(opts: ShakedownRunOptions): number {
  const env = opts.env ?? process.env;
  const home = env.HOME ?? os.homedir();
  const pinRoot = path.resolve(
    env.FACTORY_PIN_ROOT ?? path.join(home, ".local/share/factory/pins"),
  );
  const pin = path.join(pinRoot, "current");
  if (!fs.statSync(pin, { throwIfNoEntry: false })?.isDirectory()) {
    throw new ShakedownError(
      "no pinned build: run bootstrap/promote.sh first",
      1,
    );
  }
  const shakedownDir = path.resolve(opts.shakedownDir);
  const runConfig =
    env.RUN_CONFIG ?? path.resolve(shakedownDir, "../run/self.yaml");
  const target =
    opts.target ??
    path.join(
      home,
      ".local/share/factory/shakedown",
      `kv-${stampNow(opts.now)}`,
    );
  const iterations = env.ITERATIONS ?? "1";
  const factoryEntry = path.join(pin, "bin", "factory.ts");

  makeShakedownRepo({ dest: target, env });
  mustRun(
    "bun",
    [
      "run",
      factoryEntry,
      "init",
      "--repo",
      target,
      "--goal",
      "kv",
      "--intent",
      path.join(shakedownDir, "intent.md"),
    ],
    { cwd: shakedownDir, env, inherit: true },
  );

  const runRes = spawnSync(
    "bun",
    [
      "run",
      factoryEntry,
      "run",
      "--repo",
      target,
      "--goal",
      "kv",
      "--run-config",
      runConfig,
      "--iterations",
      iterations,
    ],
    { windowsHide: true, cwd: shakedownDir, env, stdio: "inherit" },
  );
  if (runRes.error) throw new ShakedownError(runRes.error.message, 127);
  const code = runRes.status ?? 1;

  spawnSync(
    "bun",
    ["run", factoryEntry, "status", "--repo", target, "--goal", "kv"],
    { windowsHide: true, cwd: shakedownDir, env, stdio: "inherit" },
  );

  logger.info(`target=${target} pin=${fs.realpathSync(pin)} run_exit=${code}`);
  return code;
}
