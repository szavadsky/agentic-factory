/** Rendered variant budget contract rule. */

import {
  fileOf,
  hashString,
  libraryDefaultsSignature,
  pushFinding,
} from "./prompt-contract-common.js";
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
import type { createEngine } from "./prompts-layers.js";

type Engine = ReturnType<typeof createEngine>;

const renderedSizes = new Map<string, number>();

function variantKey(fragment: PromptFragmentInfo, root: string): string {
  if (fragment.variant === "message") return "";
  const agent = fragment.agent ?? root.slice(root.lastIndexOf("/") + 1);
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

function checkResumedDenovoBudget(
  budgets: Readonly<Record<string, number>>,
  root: string,
  fragment: PromptFragmentInfo,
  agent: string,
  key: string,
  bytes: number,
  requireBudgets: boolean,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  const initialBudget = budgets[agent];
  const entry = budgets[key];
  if (
    entry !== undefined &&
    initialBudget !== undefined &&
    entry > initialBudget
  ) {
    pushFinding(findings, seen, {
      file: fileOf(fragment),
      rule: "budget",
      identity: root,
      message: `resumed-denovo budget ${entry} is above ${agent}'s initial budget ${initialBudget}`,
    });
  }
  if (entry === undefined && requireBudgets) {
    pushFinding(findings, seen, {
      file: fileOf(fragment),
      rule: "budget",
      identity: root,
      message: `top variant ${root} has no budget entry "${key}"`,
    });
  }
  const limit = entry ?? initialBudget;
  if (limit === undefined) {
    return;
  }
  if (bytes > limit) {
    pushFinding(findings, seen, {
      file: fileOf(fragment),
      rule: "budget",
      identity: root,
      message: `rendered ${root} is ${bytes} bytes, over its ${limit} budget`,
    });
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

function checkStandardBudget(
  budgets: Readonly<Record<string, number>>,
  root: string,
  fragment: PromptFragmentInfo,
  key: string,
  bytes: number,
  requireBudgets: boolean,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  const budget = budgets[key];
  if (budget === undefined) {
    if (requireBudgets) {
      pushFinding(findings, seen, {
        file: fileOf(fragment),
        rule: "budget",
        identity: root,
        message: `top variant ${root} has no budget entry "${key}"`,
      });
    }
    return;
  }
  if (bytes > budget) {
    pushFinding(findings, seen, {
      file: fileOf(fragment),
      rule: "budget",
      identity: root,
      message: `rendered ${root} is ${bytes} bytes, over its ${budget} budget`,
    });
  }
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
  for (const root of model.roots) {
    const fragment = model.fragments.get(root);
    if (fragment === undefined) continue;
    const key = variantKey(fragment, root);
    if (key === "") continue;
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
    const agent = fragment.agent ?? root.slice(root.lastIndexOf("/") + 1);
    if (fragment.variant === "resumed-denovo") {
      checkResumedDenovoBudget(
        budgets,
        root,
        fragment,
        agent,
        key,
        result.bytes,
        options.requireBudgets === true,
        findings,
        seen,
      );
      continue;
    }
    checkStandardBudget(
      budgets,
      root,
      fragment,
      key,
      result.bytes,
      options.requireBudgets === true,
      findings,
      seen,
    );
  }
}
