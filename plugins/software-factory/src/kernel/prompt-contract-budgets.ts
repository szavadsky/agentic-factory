/** Rendered variant budget contract rule. */

import {
  fileOf,
  hashString,
  libraryDefaultsSignature,
  pushFinding,
} from "./prompt-contract-common.js";
import { canonicalPromptLibrary } from "./prompt-contract-config.js";
import { buildPromptContractModel } from "./prompt-contract-graph.js";
import {
  canonicalSamples,
  renderFragmentText,
} from "./prompt-contract-render.js";
import type {
  PromptContractFinding,
  PromptContractModel,
  PromptContractOptions,
  PromptFragmentInfo,
} from "./prompt-contract-types.js";
import { createEngine } from "./prompts-layers.js";
import type { PromptLayer } from "./prompts-types.js";

type Engine = ReturnType<typeof createEngine>;

const renderedSizes = new Map<string, number>();

function agentOf(fragment: PromptFragmentInfo, root: string): string {
  return fragment.agent ?? root.slice(root.lastIndexOf("/") + 1);
}

function variantKey(fragment: PromptFragmentInfo, root: string): string {
  const agent = agentOf(fragment, root);
  if (fragment.variant === "resumed") return `${agent}/resumed`;
  if (fragment.variant === "resumed-denovo") return `${agent}/resumed-denovo`;
  return agent;
}

function renderedSize(
  engine: Engine,
  model: PromptContractModel,
  options: PromptContractOptions,
  root: string,
  fragment: PromptFragmentInfo,
  samples: Readonly<Record<string, unknown>>,
): { bytes: number } | { error: unknown } {
  const chainKey = (model.chains.get(root) ?? [root])
    .map(
      (identity) =>
        `${identity}:${hashString(model.fragments.get(identity)?.text ?? "")}`,
    )
    .join("|");
  const cacheKey = [
    root,
    fragment.variant ?? "",
    chainKey,
    hashString(fragment.definitions.content ?? ""),
    libraryDefaultsSignature(options.library),
    options.samples === undefined
      ? "canonical"
      : hashString(JSON.stringify(samples)),
  ].join("|");
  const cached = renderedSizes.get(cacheKey);
  if (cached !== undefined) return { bytes: cached };
  try {
    const rendered = renderFragmentText(engine, options.library, fragment, {
      ...samples,
    });
    const bytes = Buffer.byteLength(rendered, "utf8");
    if (renderedSizes.size >= 2000) renderedSizes.clear();
    renderedSizes.set(cacheKey, bytes);
    return { bytes };
  } catch (error) {
    return { error };
  }
}

function pushRenderError(
  fragment: PromptFragmentInfo,
  root: string,
  error: unknown,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  if (fragment.syntaxError === undefined) {
    pushFinding(findings, seen, {
      file: fileOf(fragment),
      rule: "syntax",
      identity: root,
      message: `rendering ${root} failed: ${(error as Error).message}`,
    });
  }
}

/** The bytes `root` may render to; a resumed-denovo render falls back to its agent's initial budget. */
function budgetLimit(
  budgets: Readonly<Record<string, number>>,
  root: string,
  fragment: PromptFragmentInfo,
  key: string,
): number | undefined {
  if (fragment.variant !== "resumed-denovo") return budgets[key];
  return budgets[key] ?? budgets[agentOf(fragment, root)];
}

/** Problems with `root`'s budget entry itself, whatever it renders to. */
function budgetEntryProblems(
  budgets: Readonly<Record<string, number>>,
  root: string,
  fragment: PromptFragmentInfo,
  key: string,
  requireBudgets: boolean,
): string[] {
  const entry = budgets[key];
  if (entry === undefined) {
    return requireBudgets
      ? [`top variant ${root} has no budget entry "${key}"`]
      : [];
  }
  if (fragment.variant !== "resumed-denovo") return [];
  const agent = agentOf(fragment, root);
  const initial = budgets[agent];
  return initial !== undefined && entry > initial
    ? [
        `resumed-denovo budget ${entry} is above ${agent}'s initial budget ${initial}`,
      ]
    : [];
}

/**
 * Sizes a root over the shipped layers alone, as the lint gate renders it, to
 * say how much of an over-budget render the overlay is responsible for.
 */
function overlayShare(
  shippedLayers: readonly PromptLayer[],
  options: PromptContractOptions,
  samples: Readonly<Record<string, unknown>>,
): (root: string, bytes: number) => string {
  let shipped:
    | {
        engine: Engine;
        model: PromptContractModel;
        options: PromptContractOptions;
      }
    | undefined;
  return (root, bytes) => {
    if (shipped === undefined) {
      const library = canonicalPromptLibrary(shippedLayers);
      shipped = {
        engine: createEngine(shippedLayers),
        model: buildPromptContractModel({
          layers: shippedLayers,
          library,
        }),
        options: { ...options, layers: shippedLayers, library },
      };
    }
    const fragment = shipped.model.fragments.get(root);
    if (fragment === undefined) {
      return `; the overlay's share is all ${bytes} bytes (no shipped ${root})`;
    }
    const result = renderedSize(
      shipped.engine,
      shipped.model,
      shipped.options,
      root,
      fragment,
      samples,
    );
    if ("error" in result) throw result.error;
    return `; the overlay's share is ${bytes - result.bytes} bytes (shipped templates alone render ${result.bytes})`;
  };
}

/** Rendered variant budget checks against config/prompt-budgets.json. */
export function budgetFindings(
  engine: Engine,
  model: PromptContractModel,
  options: PromptContractOptions,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  if (options.budgets === undefined) return;
  const budgets = options.budgets;
  const samples = options.samples ?? canonicalSamples();
  const share =
    options.shippedLayers === undefined
      ? undefined
      : overlayShare(options.shippedLayers, options, samples);
  for (const root of model.roots) {
    const fragment = model.fragments.get(root);
    if (fragment === undefined) continue;
    const key = variantKey(fragment, root);
    // Only turn tops require an entry; a cause message is measured when it has one.
    if (fragment.variant === "message" && budgets[key] === undefined) continue;
    const result = renderedSize(
      engine,
      model,
      options,
      root,
      fragment,
      samples,
    );
    if ("error" in result) {
      pushRenderError(fragment, root, result.error, findings, seen);
      continue;
    }
    for (const message of budgetEntryProblems(
      budgets,
      root,
      fragment,
      key,
      options.requireBudgets === true,
    )) {
      pushFinding(findings, seen, {
        file: fileOf(fragment),
        rule: "budget",
        identity: root,
        message,
      });
    }
    const limit = budgetLimit(budgets, root, fragment, key);
    if (limit !== undefined && result.bytes > limit) {
      pushFinding(findings, seen, {
        file: fileOf(fragment),
        rule: "budget",
        identity: root,
        message: `rendered ${root} is ${result.bytes} bytes, over its ${limit} budget${share?.(root, result.bytes) ?? ""}`,
      });
    }
  }
}
