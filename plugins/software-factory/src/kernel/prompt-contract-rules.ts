/** Orchestration and tree-shape rules for the prompt contract check. */

import path from "node:path";
import { budgetFindings } from "./prompt-contract-budgets.js";
import {
  fileOf,
  layerTopNames,
  pushFinding,
  walkFiles,
} from "./prompt-contract-common.js";
import { addendumMarkerCount } from "./prompt-contract-definitions.js";
import { fieldFindings } from "./prompt-contract-fields.js";
import {
  addendumAfterDefinitions,
  modelInventory,
} from "./prompt-contract-graph.js";
import { referenceSeeds } from "./prompt-contract-seeds.js";
import type {
  PromptContractFinding,
  PromptContractModel,
  PromptContractOptions,
} from "./prompt-contract-types.js";
import {
  includeVariableFindings,
  prefixFindings,
  proseFindings,
  registryFindings,
  schemaReferenceFindings,
} from "./prompt-contract-vars.js";
import { createEngine } from "./prompts-layers.js";
import type { PromptLayer } from "./prompts-types.js";

/** Problems with top names and kept variants across layers. */
function topShapeFindings(
  layers: readonly PromptLayer[],
  model: PromptContractModel,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  for (const layer of layers) {
    const { initial, messages } = layerTopNames(layer);
    for (const name of [...initial]
      .filter((value) => messages.has(value))
      .sort()) {
      const file = layer.dir
        ? path.join(layer.dir, "top", "initial", `${name}.md`)
        : (layer.sourceFile ?? `top/initial/${name}.md`);
      pushFinding(findings, seen, {
        file,
        rule: "top-shape",
        identity: `top/initial/${name}`,
        message: `top prompt "${name}" is defined in both top/initial and top/messages in one prompts layer`,
      });
    }
  }
  for (const fragment of model.fragments.values()) {
    if (fragment.kind !== "top") continue;
    if (
      fragment.variant !== "resumed" &&
      fragment.variant !== "resumed-denovo"
    ) {
      continue;
    }
    const agent = fragment.agent ?? "";
    if (
      model.fragments.has(`top/initial/${agent}`) ||
      model.fragments.has(`top/messages/${agent}`)
    ) {
      continue;
    }
    pushFinding(findings, seen, {
      file: fileOf(fragment),
      rule: "top-shape",
      identity: fragment.identity,
      message: `top prompt "${agent}" is defined in ${fragment.identity} with no top/initial or top/messages counterpart`,
    });
  }
}

/** Syntax, include-edge and addendum-marker checks for every fragment. */
function fragmentFindings(
  model: PromptContractModel,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  for (const fragment of model.fragments.values()) {
    if (fragment.syntaxError !== undefined) {
      pushFinding(findings, seen, {
        file: fragment.syntaxSource ?? fileOf(fragment),
        rule: "syntax",
        identity: fragment.identity,
        message: `Liquid parse error: ${fragment.syntaxError}`,
      });
    }
    for (const problem of fragment.includeProblems) {
      pushFinding(findings, seen, {
        file: problem.sourceFile ?? fileOf(fragment),
        rule: "orphan-include",
        identity: fragment.identity,
        message: `${fragment.identity} ${problem.message}`,
      });
    }
    const markers = addendumMarkerCount(fragment.base);
    if (markers > 1) {
      pushFinding(findings, seen, {
        file: fileOf(fragment),
        rule: "addendum",
        identity: fragment.identity,
        message: `${fragment.identity} has ${markers} {% addendum %} markers; a template may place its addenda at most once`,
      });
    }
  }
}

/** Orphan addendum checks for a layer's directory walk. */
function dirOrphanAddendumFindings(
  layer: PromptLayer,
  model: PromptContractModel,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  if (layer.dir === undefined) return;
  for (const file of walkFiles(layer.dir, () => true)) {
    const rel = path.relative(layer.dir, file).split(path.sep).join("/");
    if (!rel.endsWith(".addendum.md")) continue;
    const identity = rel.slice(0, -".addendum.md".length);
    if (model.fragments.has(identity)) continue;
    pushFinding(findings, seen, {
      file,
      rule: "addendum",
      identity,
      message: `orphan addendum has no base template "${identity}" in any layer`,
    });
  }
}

/** Orphan addendum checks for a layer's in-text addenda entries. */
function textOrphanAddendumFindings(
  layer: PromptLayer,
  model: PromptContractModel,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  for (const [identity, texts] of Object.entries(layer.addenda ?? {})) {
    if (texts.length === 0 || model.fragments.has(identity)) continue;
    pushFinding(findings, seen, {
      file: layer.sourceFile ?? identity,
      rule: "addendum",
      identity,
      message: `orphan addendum has no base template "${identity}" in any layer`,
    });
  }
}

/** Orphan addendum checks for every layer. */
function orphanAddendumFindings(
  layers: readonly PromptLayer[],
  model: PromptContractModel,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  for (const layer of layers) {
    dirOrphanAddendumFindings(layer, model, findings, seen);
    textOrphanAddendumFindings(layer, model, findings, seen);
  }
}

/** Definitions-block shape for every top. */
function definitionsFindings(
  model: PromptContractModel,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  for (const root of model.roots) {
    const fragment = model.fragments.get(root);
    if (fragment === undefined) continue;
    if (fragment.definitions.start === undefined) {
      pushFinding(findings, seen, {
        file: fileOf(fragment),
        rule: "definitions-block",
        identity: root,
        message: `${root} has no final definitions block`,
      });
      continue;
    }
    for (const problem of fragment.definitions.problems) {
      pushFinding(findings, seen, {
        file: fileOf(fragment),
        rule: "definitions-block",
        identity: root,
        message: `${root}: ${problem}`,
      });
    }
    if (addendumAfterDefinitions(fragment)) {
      pushFinding(findings, seen, {
        file: fragment.addenda[0]?.sourceFile ?? fileOf(fragment),
        rule: "prefix",
        identity: root,
        message: `${root} addendum lands after the definitions block; add the {% addendum %} marker before the definitions`,
      });
    }
  }
}

/** Dead include fragments outside every top/field/reference root. */
function orphanFragmentFindings(
  model: PromptContractModel,
  options: PromptContractOptions,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  const allIdentities = [...model.fragments.keys()];
  const seeds = new Set<string>([
    ...model.roots,
    ...allIdentities.filter((id) => model.fragments.get(id)?.kind === "field"),
    ...referenceSeeds(options.referenceRoot, allIdentities, options.extraRoots),
  ]);
  const live = new Set(seeds);
  const queue = [...seeds];
  for (let i = 0; i < queue.length; i += 1) {
    const fragment = model.fragments.get(queue[i]!);
    if (fragment === undefined) continue;
    for (const next of [
      ...fragment.includes,
      ...fragment.definitions.includes,
    ]) {
      if (live.has(next)) continue;
      live.add(next);
      queue.push(next);
    }
  }
  for (const fragment of model.fragments.values()) {
    if (fragment.kind !== "include") continue;
    if (live.has(fragment.identity)) continue;
    pushFinding(findings, seen, {
      file: fileOf(fragment),
      rule: "orphan-include",
      identity: fragment.identity,
      message: `orphan include fragment "${fragment.identity}" is not referenced by any top, config, src, or test`,
      unreferenced: true,
    });
  }
}

/** Evaluates every contract rule over a built model. */
export function collectPromptContractFindings(
  options: PromptContractOptions,
  model: PromptContractModel,
): PromptContractFinding[] {
  const findings: PromptContractFinding[] = [];
  const seen = new Set<string>();
  if (model.fragments.size === 0) return findings;
  const engine = createEngine(options.layers);
  const { includes } = modelInventory(model);
  topShapeFindings(options.layers, model, findings, seen);
  fragmentFindings(model, findings, seen);
  orphanAddendumFindings(options.layers, model, findings, seen);
  definitionsFindings(model, findings, seen);
  prefixFindings(engine, model, options, findings, seen);
  includeVariableFindings(model, includes, findings, seen);
  orphanFragmentFindings(model, options, findings, seen);
  proseFindings(model, options, findings, seen);
  if (options.checkRegistry === true) {
    registryFindings(model, findings, seen);
  }
  schemaReferenceFindings(model, findings, seen);
  fieldFindings(model, options, findings, seen);
  budgetFindings(engine, model, options, findings, seen);
  return options.displayFile === undefined
    ? findings
    : findings.map((finding) => ({
        ...finding,
        file: options.displayFile!(finding.file),
      }));
}
