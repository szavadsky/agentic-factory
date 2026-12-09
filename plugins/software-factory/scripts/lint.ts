import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { bootstrapRunProblems } from "./bootstrap-run-lint.js";
import { ciWorkflowProblems } from "./ci-workflow-lint.js";
import { checkDocLinks } from "./doc-links.js";
import { duplicateHelperProblems } from "./duplicate-helpers.js";
import { interfaceLintProblems } from "./interface-lint.js";
import { pluginManifestProblems } from "./plugin-manifest.js";
import { promptProblems, siblingPromptsDir } from "./prompt-lint.js";
import { promptProseProblems } from "./prompt-prose-lint.js";
import { promptVarRegistryProblems } from "./prompt-var-registry-lint.js";
import { shellLintProblems } from "./shell-lint.js";
import { testPolicyProblems } from "./test-policy-lint.js";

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
 * The tree-relative prompts dir for a bare gate export: the beside-package
 * sibling is missing, `root` is a real package (not a test fixture), and the
 * tree sibling exists.
 */
function bareExportSiblingDir(
  root: string,
  treeRoot: string,
): string | undefined {
  if (fs.existsSync(siblingPromptsDir(root))) return undefined;
  if (!fs.existsSync(path.join(root, "package.json"))) return undefined;
  const treeSibling = path.join(treeRoot, "plugins", "self-improve", "prompts");
  return fs.existsSync(treeSibling) ? treeSibling : undefined;
}

/** Every problem the gate's own passes name for `root`. */
export function lintGateProblems(root: string): string[] {
  const treeRoot = resolveShellTreeRoot(root);
  return [
    ...promptProblems(root, bareExportSiblingDir(root, treeRoot)),
    ...promptProseProblems(root),
    ...promptVarRegistryProblems(root),
    ...duplicateHelperProblems(root),
    ...interfaceLintProblems(root),
    ...pluginManifestProblems(root),
    ...shellLintProblems(treeRoot),
    ...bootstrapRunProblems(treeRoot),
    ...ciWorkflowProblems(treeRoot),
    ...checkDocLinks(root),
    ...testPolicyProblems(root),
  ];
}

export interface LintGateResult {
  code: number;
  /** The gate's combined output, in print order. */
  output: string;
}

/**
 * The lint gate. A red record keeps only the tail of the gate output
 * (`GATE_OUTPUT_CAP`), and the report's diagnostic cap can drop the errors
 * entirely, as the lint-ratchet merge-checks log did. The error-only pass
 * repeats them at the end, uncapped, so a capped tail holds them. It runs even
 * when the report is red: that red run is exactly when they must survive.
 */
export function runLintGate(root: string): LintGateResult {
  const problems = lintGateProblems(root);
  const output = problems.map((problem) => `${problem}\n`);
  const bin = path.join(root, "node_modules", ".bin");

  function runBinary(command: string, args: readonly string[]): number {
    const result = spawnSync(command, [...args], {
      cwd: root,
      encoding: "utf8",
    });
    if (result.error) throw result.error;
    output.push(result.stdout ?? "", result.stderr ?? "");
    return result.status ?? 1;
  }

  const report = runBinary(path.join(bin, "biome"), ["lint", "."]);
  const errors = runBinary(path.join(bin, "biome"), [
    "lint",
    ".",
    "--diagnostic-level=error",
    "--max-diagnostics=none",
  ]);
  if (report !== 0 || errors !== 0) {
    return { code: report || errors, output: output.join("") };
  }

  const knip = runBinary(path.join(bin, "knip"), []);
  return {
    code: knip !== 0 || problems.length > 0 ? 1 : 0,
    output: output.join(""),
  };
}

if (import.meta.main) {
  const root = path.resolve(
    process.argv[2] ?? path.join(import.meta.dir, ".."),
  );
  const result = runLintGate(root);
  process.stderr.write(result.output);
  process.exit(result.code);
}
