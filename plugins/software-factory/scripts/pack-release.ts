/** Packs the plugin into a self-contained release directory and tarball. */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { removeFileSync, removeTreeSync } from "../src/core/fs-retry.js";
import { stageRelease, verifyStage } from "./pack-release-files.js";
import { writeDeterministicTarGz } from "./pack-release-tar.js";

export interface PackReleaseOptions {
  /** Plugin directory to pack; defaults to this script's plugin. */
  pluginDir?: string;
  /** Output directory; defaults to `<pluginDir>/dist`. */
  outDir?: string;
  /** Test seam: runs on the staged tree before verification. */
  afterStage?: (stageDir: string) => void;
}

export interface PackReleaseResult {
  /** The staged and verified plugin directory. */
  dir: string;
  /** The gzipped tarball path, the CLI's last stdout line. */
  tarball: string;
  /** The manifest version the file names carry. */
  version: string;
}

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

const BUNDLED_ENTRIES: readonly (readonly [string, string])[] = [
  ["bin/factory.ts", "bin/factory.js"],
  ["src/dashboard/server-entry.ts", "bin/dashboard-server.js"],
  ["src/core/os/console-wrapper.ts", "bin/console-wrapper.js"],
  ["src/harness/acpx/raw-launcher.ts", "bin/raw-launcher.js"],
  ["src/harness/lsp/frontmatter.ts", "bin/frontmatter.js"],
  ["src/harness/lsp/yaml-server.ts", "bin/yaml-server.js"],
];

function readVersion(pluginDir: string): string {
  const file = path.join(pluginDir, ".claude-plugin", "plugin.json");
  const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as {
    version?: unknown;
  };
  if (typeof manifest.version !== "string" || !SEMVER.test(manifest.version)) {
    throw new Error(
      `${file}: version must be semver, got ${JSON.stringify(manifest.version)}`,
    );
  }
  return manifest.version;
}

function bundleEntry(pluginDir: string, entry: string, outFile: string): void {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const result = spawnSync(
    process.execPath,
    ["build", entry, "--target", "bun", "--outfile", outFile],
    { cwd: pluginDir, encoding: "utf8", windowsHide: true },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const output = (result.stderr || result.stdout || "").trim();
    throw new Error(`bun build ${entry} failed:\n${output}`);
  }
}

function bundleAll(pluginDir: string, stageDir: string): void {
  for (const [entry, out] of BUNDLED_ENTRIES) {
    bundleEntry(pluginDir, entry, path.join(stageDir, out));
  }
}

/**
 * Pre-builds the dashboard SPA into `<stageDir>/public/` so the bundled
 * `bin/dashboard-server.js` avoids Bun HTML-route imports (`--outfile` fails
 * on them, and `--outdir` resolves `./index-*.js` relative to `process.cwd()`).
 */
function buildDashboardPublic(pluginDir: string, stageDir: string): void {
  const outDir = path.join(stageDir, "public");
  fs.mkdirSync(outDir, { recursive: true });
  const result = spawnSync(
    process.execPath,
    ["build", "src/dashboard/web/index.html", "--minify", "--outdir", outDir],
    { cwd: pluginDir, encoding: "utf8", windowsHide: true },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const output = (result.stderr || result.stdout || "").trim();
    throw new Error(`bun build dashboard web failed:\n${output}`);
  }
}

function stageCtrfSchemas(pluginDir: string, stageDir: string): void {
  const require = createRequire(path.join(pluginDir, "package.json"));
  let distDir: string;
  try {
    const pkgPath = require.resolve("ctrf/package.json");
    distDir = path.join(path.dirname(pkgPath), "dist");
  } catch {
    const entryDir = path.dirname(require.resolve("ctrf"));
    distDir =
      path.basename(entryDir) === "dist"
        ? entryDir
        : path.join(entryDir, "dist");
  }
  const binDir = path.join(stageDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  for (const file of fs.readdirSync(distDir)) {
    if (/^ctrf-schema-.*\.json$/.test(file)) {
      // The bundled bin entrypoints load CTRF schemas from beside the
      // executable at runtime; they are not emitted by `bun build`, so
      // ship the schema files from the `ctrf` package alongside them.
      fs.copyFileSync(path.join(distDir, file), path.join(binDir, file));
    }
  }
}

function parseOut(argv: readonly string[]): string | undefined {
  let out: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--out") {
      const value = argv[++i];
      if (value === undefined) throw new Error("--out requires a directory");
      out = value;
    } else if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return out;
}

/**
 * Packs the plugin at `pluginDir` into `outDir/software-factory-<version>/`
 * and `outDir/software-factory-<version>.tar.gz`; throws with every staging
 * problem when verification fails.
 */
export function packRelease(opts: PackReleaseOptions = {}): PackReleaseResult {
  const pluginDir = path.resolve(
    opts.pluginDir ?? path.resolve(import.meta.dir, ".."),
  );
  const outDir =
    opts.outDir === undefined
      ? path.join(pluginDir, "dist")
      : path.resolve(opts.outDir);
  const version = readVersion(pluginDir);
  const name = `software-factory-${version}`;
  const dir = path.join(outDir, name);
  const tarball = path.join(outDir, `${name}.tar.gz`);

  removeTreeSync(dir);
  removeFileSync(tarball);
  fs.mkdirSync(dir, { recursive: true });
  bundleAll(pluginDir, dir);
  buildDashboardPublic(pluginDir, dir);
  stageRelease({ pluginDir, stageDir: dir });
  stageCtrfSchemas(pluginDir, dir);

  if (opts.afterStage !== undefined) opts.afterStage(dir);

  const problems = verifyStage(dir);
  if (problems.length > 0) {
    throw new Error(
      `release pack failed verification:\n${problems
        .map((problem) => `  ${problem}`)
        .join("\n")}`,
    );
  }
  writeDeterministicTarGz(dir, name, tarball);
  return { dir, tarball, version };
}

if (import.meta.main) {
  try {
    const out = parseOut(process.argv.slice(2));
    const result = packRelease(
      out === undefined ? {} : { outDir: path.resolve(out) },
    );
    process.stdout.write(`${result.tarball}\n`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`pack-release: ${message}\n`);
    process.exit(1);
  }
}
