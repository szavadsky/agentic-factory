/** The one prompt contract check: shipped gate, launch preflight and inventory. */

import fs from "node:fs";
import path from "node:path";
import { packageRoot } from "../core/package-root.js";
import { errorMessage } from "../core/text.js";
import { asLaunchTarget } from "./config.js";
import type { Finding } from "./findings-types.js";
import {
  canonicalPromptLibrary,
  displayPathFor,
  packageArtifactVars,
  packageBudgets,
  packageLiteralNames,
  packageUnmigratedTops,
  promptConfig,
  shippedBaseTexts,
  shippedPromptLayers,
  siblingPromptSeeds,
  siblingPromptsDir,
} from "./prompt-contract-config.js";
import {
  buildPromptContractModel,
  modelInventory,
} from "./prompt-contract-graph.js";
import { canonicalSamples } from "./prompt-contract-render.js";
import { collectPromptContractFindings } from "./prompt-contract-rules.js";
import { requiredPromptFindings } from "./prompt-contract-required.js";
import type {
  PromptContractAnalysis,
  PromptContractOptions,
} from "./prompt-contract-types.js";
import { promptLayersFor, promptLibraryForLayers } from "./prompts.js";
import type { PromptLayer, PromptLibrary } from "./prompts-types.js";
import type { ConfigBundle, ConfigFiles, LaunchTarget } from "./types.js";

/** Runs every prompt contract rule over an effective layer stack. */
export function analyzePromptContract(
  options: PromptContractOptions,
): PromptContractAnalysis {
  const unmigrated = options.unmigrated ?? packageUnmigratedTops();
  const model = buildPromptContractModel({
    layers: options.layers,
    library: options.library,
    unmigrated,
  });
  const findings = collectPromptContractFindings(
    {
      ...options,
      budgets: options.budgets ?? packageBudgets(),
      unmigrated,
      artifactVars: options.artifactVars ?? packageArtifactVars(),
      literalNames: options.literalNames ?? packageLiteralNames(),
    },
    model,
  );
  return { ...modelInventory(model), findings };
}

/**
 * Every prompt-contract problem in the shipped prompt trees under `root` and
 * its sibling self-improve prompts, formatted for the lint gate.
 */
export function promptContractProblems(
  root: string,
  siblingDirOverride?: string,
): string[] {
  const resolvedRoot = path.resolve(root);
  const promptsDir = path.join(resolvedRoot, "prompts");
  const siblingDir = siblingDirOverride ?? siblingPromptsDir(resolvedRoot);
  const hasFactory = fs.existsSync(promptsDir);
  const hasSibling = fs.existsSync(siblingDir);
  const missingSibling =
    !hasSibling && path.basename(path.dirname(resolvedRoot)) === "plugins"
      ? `prompt contract: sibling prompts missing at ${siblingDir}; restore plugins/self-improve/prompts so its coverage holds`
      : undefined;
  if (!hasFactory && !hasSibling) {
    return missingSibling === undefined ? [] : [missingSibling];
  }
  const layers: PromptLayer[] = [];
  if (hasSibling) layers.push({ dir: siblingDir });
  if (hasFactory) layers.push({ dir: promptsDir });
  const problems: string[] = [];
  if (missingSibling !== undefined) problems.push(missingSibling);
  let library: PromptLibrary;
  try {
    library = canonicalPromptLibrary(layers);
  } catch (error) {
    return [...problems, `prompt contract: ${(error as Error).message}`];
  }
  const budgets = promptConfig<Record<string, number>>(
    resolvedRoot,
    "prompt-budgets.json",
    {},
  );
  const unmigrated = new Set(
    promptConfig<string[]>(resolvedRoot, "prompt-unmigrated-tops.json", []),
  );
  const artifactVars = promptConfig<Record<string, string>>(
    resolvedRoot,
    "prompt-artifact-vars.json",
    {},
  );
  const literalNames = new Set(
    promptConfig<string[]>(resolvedRoot, "prompt-literal-names.json", []),
  );
  const analysis = analyzePromptContract({
    layers,
    library,
    samples: canonicalSamples(),
    budgets,
    requireBudgets: resolvedRoot === path.resolve(packageRoot),
    unmigrated,
    artifactVars,
    literalNames,
    checkRegistry: fs.existsSync(
      path.join(resolvedRoot, "src", "kernel", "prompt-var-registry.ts"),
    ),
    referenceRoot: resolvedRoot,
    displayFile: displayPathFor(resolvedRoot),
  });
  for (const finding of analysis.findings) {
    problems.push(`prompt contract: ${finding.file}: ${finding.message}`);
  }
  return problems;
}

function extractQuotedPath(message: string): string | undefined {
  return /"([^"]+)"/.exec(message)?.[1];
}

function hasFile(dir: string): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some(
    (entry) => !entry.isDirectory() || hasFile(path.join(dir, entry.name)),
  );
}

function layerHasPromptContent(layer: PromptLayer): boolean {
  if (layer.frozen) return false;
  if (Object.keys(layer.texts ?? {}).length > 0) return true;
  if (Object.keys(layer.addenda ?? {}).length > 0) return true;
  return layer.dir !== undefined && hasFile(layer.dir);
}

/**
 * Prompt findings over a config's effective layers, for launch preflight and cross-layer `factory validate`. Findings scoped `prompt-contract` warn at launch; unscoped ones (layers that cannot be read, a required prompt that cannot be rendered) refuse it.
 */
export function configPromptContractFindings(
  configs: ConfigBundle,
  targetOrRoot: LaunchTarget | string,
  files?: ConfigFiles,
  options?: { goalDir?: string },
): Finding[] {
  const target = asLaunchTarget(targetOrRoot);
  const configFiles = files ?? configs.files;
  let layers: PromptLayer[];
  try {
    layers = promptLayersFor(configs.process, target, {
      run: configs.run,
      repo: configs.repo,
      files: configFiles,
      ...(configFiles?.run !== undefined
        ? { runConfigPath: configFiles.run }
        : {}),
    });
  } catch (error) {
    const message = (error as Error).message;
    return [
      {
        file:
          extractQuotedPath(message) ??
          configFiles?.run ??
          path.join(target.configDir, ".factory", "run.yaml"),
        key: "prompt-contract",
        message,
      },
    ];
  }
  // Shipped templates alone are the lint gate's to check: nothing to render.
  if (!layers.some(layerHasPromptContent)) return [];
  let library: PromptLibrary;
  try {
    library = promptLibraryForLayers(layers, configs.process, {
      aliases: configs.run.aliases,
      run: configs.run,
      repo: configs.repo,
      files: configFiles,
      ...(configFiles?.run !== undefined
        ? { runConfigPath: configFiles.run }
        : {}),
      ...(options?.goalDir !== undefined ? { goalDir: options.goalDir } : {}),
    });
  } catch (error) {
    const message = (error as Error).message;
    return [
      {
        file:
          extractQuotedPath(message) ??
          configFiles?.processOverride ??
          configFiles?.run ??
          path.join(target.configDir, ".factory", "run.yaml"),
        key: "prompt-contract",
        message,
      },
    ];
  }
  const required = requiredPromptFindings(
    configs.process,
    layers,
    library,
    configFiles === undefined
      ? path.join(target.configDir, ".factory", "process.yaml")
      : fs.existsSync(configFiles.processOverride)
        ? configFiles.processOverride
        : configFiles.processDefault,
  );
  let analysis: PromptContractAnalysis;
  try {
    analysis = analyzePromptContract({
      layers,
      library,
      samples: canonicalSamples(),
      budgets: packageBudgets(),
      shippedLayers: shippedPromptLayers(),
      unmigrated: packageUnmigratedTops(),
      artifactVars: packageArtifactVars(),
      checkRegistry: false,
      extraRoots: [...siblingPromptSeeds()],
    });
  } catch (error) {
    // An unreadable file no required prompt needs: warn, naming it.
    return [
      ...required,
      {
        file:
          (error as NodeJS.ErrnoException).path ??
          configFiles?.run ??
          path.join(target.configDir, ".factory", "run.yaml"),
        key: "prompt-contract",
        scope: "prompt-contract",
        message: errorMessage(error),
      },
    ];
  }
  const shipped = shippedBaseTexts();
  return [
    ...required,
    ...analysis.findings
      .filter(
        (finding) =>
          !(
            finding.rule === "orphan-include" &&
            finding.unreferenced === true &&
            finding.identity !== undefined &&
            shipped.has(finding.identity)
          ),
      )
      .map(
        (finding): Finding => ({
          file: finding.file,
          key: finding.rule,
          scope: "prompt-contract",
          message: finding.message,
        }),
      ),
  ];
}
