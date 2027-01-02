import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../src/core/os/index.js";
import { gateTreeRoot } from "../src/kernel/gate-roots.js";
import { promptContractProblems } from "../src/kernel/prompt-contract.js";
import { siblingPromptsDir } from "../src/kernel/prompt-contract-config.js";
import { bootstrapRunProblems } from "./bootstrap-run-lint.js";
import { outputKindOwnershipProblems } from "./check-output-kind-ownership.js";
import { ciWorkflowProblems } from "./ci-workflow-lint.js";
import {
  dependencyLicenseProblems,
  rootDependencyLicenseProblems,
} from "./dependency-licenses.js";
import { derivePurityProblems } from "./derive-purity-lint.js";
import { checkDocLinks } from "./doc-links.js";
import { duplicateHelperProblems } from "./duplicate-helpers.js";
import { duplicatePromptProblems } from "./duplicate-prompts.js";
import { fsRetryLintProblems } from "./fs-retry-lint.js";
import { interfaceLintProblems } from "./interface-lint.js";
import { MANIFEST, pluginManifestProblems } from "./plugin-manifest.js";
import { releaseCheckProblems } from "./release-check.js";
import { shellLintProblems } from "./shell-lint.js";
import { testPolicyProblems } from "./test-policy-lint.js";
import { treeInputsProblems } from "./tree-inputs-lint.js";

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

/**
 * The root install (`package.json` in sync with the plugin, and no root
 * `skills/` copy) of the tree under test, by the release check's
 * `--sync-only` rules. Empty for a tree that does not hold this package.
 */
function rootInstallProblems(treeRoot: string): string[] {
  const pluginDir = path.join(treeRoot, "plugins", "software-factory");
  if (
    !fs.existsSync(path.join(pluginDir, MANIFEST)) &&
    !fs.existsSync(path.join(pluginDir, "package.json"))
  ) {
    return [];
  }
  return releaseCheckProblems(treeRoot, { syncOnly: true }).map(
    (problem) => `root install lint: ${problem}`,
  );
}

/** Every problem the gate's own passes name for `root`. */
export function lintGateProblems(root: string): string[] {
  const treeRoot = gateTreeRoot(root);
  const sibling =
    bareExportSiblingDir(root, treeRoot) ?? siblingPromptsDir(root);
  return [
    ...promptContractProblems(root, sibling),
    ...duplicatePromptProblems([
      path.join(root, "prompts"),
      sibling,
      path.join(treeRoot, ".factory", "prompts"),
    ]),
    ...duplicateHelperProblems(root),
    ...derivePurityProblems(root),
    ...outputKindOwnershipProblems(root),
    ...fsRetryLintProblems(root),
    ...interfaceLintProblems(root),
    ...pluginManifestProblems(root),
    ...shellLintProblems(treeRoot),
    ...treeInputsProblems(root, treeRoot),
    ...bootstrapRunProblems(treeRoot),
    ...ciWorkflowProblems(treeRoot),
    ...rootInstallProblems(treeRoot),
    ...dependencyLicenseProblems(root),
    ...rootDependencyLicenseProblems(treeRoot),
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
 * The inputs to {@link assembleLintGate}: each tool run plus the gate's own
 * problems, which the record appends last so a capped tail keeps them.
 */
export interface LintGateRun {
  /** The biome pass's exit code. */
  biome: number;
  /** Knip's exit code; `null` when a red pass stopped the gate first. */
  knip: number | null;
  /** Each tool's stdout and stderr, in print order. */
  readonly toolOutput: string[];
  /** The gate's own problems, one per line. */
  readonly problems: string[];
}

/**
 * The gate's record and verdict. The tools' output comes first and the gate's
 * own problems last, so the record's capped tail (`GATE_OUTPUT_CAP`) keeps
 * them. Exit codes are the tool passes' own: a red biome pass wins, with
 * `knip` `null` because it never ran; otherwise knip or any problem reds the
 * gate.
 */
export function assembleLintGate(run: LintGateRun): LintGateResult {
  const output =
    run.toolOutput.join("") +
    run.problems.map((problem) => `${problem}\n`).join("");
  if (run.knip === null) {
    return { code: run.biome, output };
  }
  return {
    code: run.knip !== 0 || run.problems.length > 0 ? 1 : 0,
    output,
  };
}

/**
 * The lint gate. The record keeps tool output first and the gate's own
 * problems last, so a capped tail keeps the problems: a red record keeps only
 * the tail of the gate output (`GATE_OUTPUT_CAP`). Biome runs once, uncapped,
 * failing on warnings; Biome sorts errors after warnings so a long warning
 * report cannot push errors out of the tail.
 *
 * Progress goes to the `onProgress` callback only, never `result.output`,
 * preserving the cap-tail guarantee while long passes stay visible live.
 */
export function runLintGate(
  root: string,
  onProgress?: (pass: string) => void,
): LintGateResult {
  onProgress?.("checks");
  const problems = lintGateProblems(root);
  const toolOutput: string[] = [];
  const bin = path.join(root, "node_modules", ".bin");

  function runBinary(command: string, args: readonly string[]): number {
    const resolved = hostOs().packageBinary(bin, command);
    if (resolved === undefined) {
      throw new Error(`${command} is not installed; run bun install`);
    }
    const result = spawnSync(resolved, [...args], {
      windowsHide: true,
      cwd: root,
      encoding: "utf8",
      // Biome runs uncapped (`--max-diagnostics=none`); the default 1 MiB
      // buffer would throw ENOBUFS and lose the whole report instead.
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    toolOutput.push(result.stdout ?? "", result.stderr ?? "");
    return result.status ?? 1;
  }

  onProgress?.("biome");
  const biome = runBinary("biome", [
    "lint",
    ".",
    "--error-on-warnings",
    "--max-diagnostics=none",
  ]);
  if (biome !== 0) {
    return assembleLintGate({
      biome,
      knip: null,
      toolOutput,
      problems,
    });
  }

  onProgress?.("knip");
  const knip = runBinary("knip", []);
  return assembleLintGate({ biome, knip, toolOutput, problems });
}

if (import.meta.main) {
  const root = path.resolve(
    process.argv[2] ?? path.join(import.meta.dir, ".."),
  );
  const result = runLintGate(root, (pass) => {
    process.stderr.write(`lint: ${pass}...\n`);
  });
  process.stderr.write(result.output);
  process.exit(result.code);
}
