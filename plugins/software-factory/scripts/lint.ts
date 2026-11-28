import { spawnSync } from "node:child_process";
import path from "node:path";
import { checkDocLinks } from "./doc-links.js";
import { duplicateHelperProblems } from "./duplicate-helpers.js";
import { interfaceLintProblems } from "./interface-lint.js";
import { pluginManifestProblems } from "./plugin-manifest.js";
import { promptProblems } from "./prompt-lint.js";
import { promptProseProblems } from "./prompt-prose-lint.js";
import { shellLintProblems } from "./shell-lint.js";

function resolveShellTreeRoot(pkgRoot: string): string {
  const configured = process.env.FACTORY_TREE_ROOT;
  if (configured) return path.resolve(configured);
  const res = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: pkgRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  return pkgRoot;
}

/**
 * The lint gate. A red record keeps only the tail of the gate output
 * (`GATE_OUTPUT_CAP`), and the report's diagnostic cap can drop the errors
 * entirely, as the lint-ratchet merge-checks log did. The error-only pass
 * repeats them at the end, uncapped, so a capped tail holds them. It runs even
 * when the report is red: that red run is exactly when they must survive.
 */
const ROOT = path.resolve(process.argv[2] ?? path.join(import.meta.dir, ".."));
const BIN = path.join(ROOT, "node_modules", ".bin");
const problems = [
  ...promptProblems(ROOT),
  ...promptProseProblems(ROOT),
  ...duplicateHelperProblems(ROOT),
  ...interfaceLintProblems(ROOT),
  ...pluginManifestProblems(ROOT),
  ...shellLintProblems(resolveShellTreeRoot(ROOT)),
  ...checkDocLinks(ROOT),
];
for (const problem of problems) console.error(problem);

function runBinary(command: string, args: readonly string[]): number {
  const result = spawnSync(command, [...args], {
    cwd: ROOT,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

const report = runBinary(path.join(BIN, "biome"), ["lint", "."]);
const errors = runBinary(path.join(BIN, "biome"), [
  "lint",
  ".",
  "--diagnostic-level=error",
  "--max-diagnostics=none",
]);
if (report !== 0 || errors !== 0) process.exit(report || errors);

const knip = runBinary(path.join(BIN, "knip"), []);
if (knip !== 0 || problems.length > 0) process.exit(1);
