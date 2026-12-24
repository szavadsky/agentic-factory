import { beforeEach } from "bun:test";
import path from "node:path";
import { analyzePromptContract } from "../../src/kernel/prompt-contract.js";
import {
  canonicalPromptLibrary,
  packageArtifactVars,
} from "../../src/kernel/prompt-contract-config.js";
import { canonicalSamples } from "../../src/kernel/prompt-contract-render.js";
import type {
  PromptContractAnalysis,
  PromptContractFinding,
} from "../../src/kernel/prompt-contract-types.js";
import type { PromptLayer } from "../../src/kernel/prompts-types.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";

export function defs(...extra: string[]): string {
  const lines = ["- `TASKFILE` = `{{ task_path }}`", ...extra];
  return [
    "{%- comment -%}definitions{%- endcomment -%}",
    ...lines,
    "{%- comment -%}enddefinitions{%- endcomment -%}",
    "",
  ].join("\n");
}

export function analyzePromptTree(
  root: string,
  options: {
    layers?: PromptLayer[];
    budgets?: Record<string, number>;
    artifactVars?: Record<string, string>;
    literalNames?: ReadonlySet<string>;
    requireBudgets?: boolean;
    shippedLayers?: PromptLayer[];
  } = {},
): PromptContractAnalysis {
  const layers = options.layers ?? [{ dir: path.join(root, "prompts") }];
  const library = canonicalPromptLibrary(layers);
  return analyzePromptContract({
    layers,
    library,
    samples: canonicalSamples(),
    budgets: options.budgets ?? {},
    artifactVars: options.artifactVars ?? packageArtifactVars(),
    literalNames: options.literalNames,
    requireBudgets: options.requireBudgets,
    shippedLayers: options.shippedLayers,
  });
}

export function findingRules(
  findings: readonly PromptContractFinding[],
): string[] {
  return findings.map((finding) => finding.rule);
}

export function withoutFieldFindings(
  findings: PromptContractFinding[],
): PromptContractFinding[] {
  return findings.filter((f) => f.rule !== "field-bijection");
}

/** A fresh prompt tree per test of the calling file; `write` adds one file. */
export function promptTree(prefix: string) {
  const tree = {
    root: "",
    write(relative: string, text: string): void {
      writeTmpFile(tree.root, relative, text);
    },
  };
  beforeEach(() => {
    tree.root = makeTmp(prefix);
  });
  return tree;
}

/** `identity message` of every finding of `rule`. */
export function findingsOf(
  findings: readonly PromptContractFinding[],
  rule: PromptContractFinding["rule"],
): string[] {
  return findings
    .filter((finding) => finding.rule === rule)
    .map((finding) => `${finding.identity} ${finding.message}`);
}
