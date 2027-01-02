/** Dry-run render entries and the top/include contract inventory. */

import { FRONT_TYPE_PROMPT } from "./prompt-flow-names.js";
import { RAW_PROMPTS } from "./prompt-dry-run-names.js";
import { declarationContext } from "./prompt-contract-render.js";
import type { PromptContractModel } from "./prompt-contract-types.js";
import { createEngine, promptContext } from "./prompts-layers.js";
import type { PromptLayer, PromptLibrary } from "./prompts-types.js";
import { TECH_LEAD_REVIEW_PROMPT } from "./steps.js";

/** One dry-run render: its marker name, bare prompt name and render target. */
type RenderEntry = {
  renderName: string;
  bareName: string;
  renderTarget: string;
};

/** Collapses a value to one short line for the inventory printout. */
function singleLineValue(value: unknown): string {
  if (value === undefined) return "<unset>";
  const text =
    typeof value === "string"
      ? value
      : typeof value === "object" && value !== null
        ? JSON.stringify(value)
        : String(value);
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > 120 ? `${collapsed.slice(0, 117)}...` : collapsed;
}

/** Render name for a top identity: resumed variants are namespaced. */
function topRenderName(agent: string, variant: string): string {
  if (variant === "resumed") return `top/resumed/${agent}`;
  if (variant === "resumed-denovo") return `top/resumed-denovo/${agent}`;
  return agent;
}

/** Legacy (non-`all`) dry-run entries: turn/raw/configured names plus resumed tops. */
function legacyRenderEntries(
  model: PromptContractModel,
  configuredNames: ReadonlySet<string>,
): RenderEntry[] {
  const names = new Set<string>([
    FRONT_TYPE_PROMPT,
    TECH_LEAD_REVIEW_PROMPT,
    ...RAW_PROMPTS,
    ...configuredNames,
  ]);
  const legacy: RenderEntry[] = [...names]
    .map((name) => ({
      renderName: name,
      bareName: name,
      renderTarget: name,
    }))
    .sort((a, b) => a.renderName.localeCompare(b.renderName));
  for (const top of model.tops) {
    if (top.variant !== "resumed") continue;
    const renderName = topRenderName(top.agent, "resumed");
    legacy.push({
      renderName,
      bareName: top.agent,
      renderTarget: renderName,
    });
  }
  return legacy.sort((a, b) => a.renderName.localeCompare(b.renderName));
}

/** Every variant and message from the effective layers plus configured prompt names, sorted by render name. */
export function dryRunRenderEntries(
  model: PromptContractModel,
  configuredNames: ReadonlySet<string>,
  all = true,
): RenderEntry[] {
  if (!all) return legacyRenderEntries(model, configuredNames);
  const entries: RenderEntry[] = [];
  const used = new Set<string>();
  for (const top of model.tops) {
    let renderName = topRenderName(top.agent, top.variant);
    if (used.has(renderName)) renderName = top.identity;
    used.add(renderName);
    entries.push({
      renderName,
      bareName: top.agent,
      renderTarget: top.identity,
    });
  }
  for (const name of configuredNames) {
    if (used.has(name)) continue;
    used.add(name);
    entries.push({
      renderName: name,
      bareName: name,
      renderTarget: name,
    });
  }
  return entries.sort((a, b) => a.renderName.localeCompare(b.renderName));
}

/**
 * Prints every top's variable inventory (with defaults) and every include's
 * chains, intersection and superset; values reflect caller-supplied values
 * over the sample/default render context.
 */
export function dryRunInventoryLines(
  model: PromptContractModel,
  library: PromptLibrary,
  layers: readonly PromptLayer[],
  vars: Readonly<Record<string, string>>,
  values: Readonly<Record<string, unknown>>,
): string[] {
  const engine = createEngine(layers);
  const baseVars: Record<string, unknown> = { ...vars, ...values };
  const lines: string[] = [];
  for (const top of model.tops) {
    const fragment = model.fragments.get(top.identity);
    const declarations = new Map(
      top.declarations.map((declaration) => [declaration.name, declaration]),
    );
    const declared = fragment
      ? declarationContext(engine, fragment, baseVars, library)
      : {};
    const context = promptContext([library.defaults], {
      ...declared,
      ...baseVars,
    });
    lines.push(`===== top inventory: ${top.identity} =====`);
    if (top.variables.length === 0) lines.push("  (none)");
    for (const name of top.variables) {
      const declaration = declarations.get(name);
      const defaulted =
        name in library.defaults || declaration?.default !== undefined;
      const callerSupplied = Object.hasOwn(values, name);
      const suffix = defaulted && !callerSupplied ? " (default)" : "";
      lines.push(`  ${name} = ${singleLineValue(context[name])}${suffix}`);
    }
  }
  for (const include of [...model.includes].sort((a, b) =>
    a.identity.localeCompare(b.identity),
  )) {
    lines.push(`===== include graph: ${include.identity} =====`);
    lines.push(
      `chains: ${include.chains.length > 0 ? include.chains.join(", ") : "none"}`,
    );
    lines.push(
      `intersection: ${include.intersection.length > 0 ? include.intersection.join(", ") : "none"}`,
    );
    lines.push(
      `superset: ${include.superset.length > 0 ? include.superset.join(", ") : "none"}`,
    );
  }
  return lines;
}
