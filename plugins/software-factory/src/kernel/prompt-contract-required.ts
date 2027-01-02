/**
 * The one prompt problem that refuses a launch or config reload: a prompt
 * an active configured step needs that no variable value can render, which
 * the prompt library tells without rendering. Active findings have
 * `scope: "blocking"` and inactive ones `scope: "prompt-contract"`: a trial
 * render that fails only depends on a value, and prompts of inactive steps
 * are not needed for this launch.
 */

import fs from "node:fs";
import path from "node:path";
import { errorMessage } from "../core/text.js";
import { artifactSummary } from "./agent/prepared-context.js";
import type { Finding } from "./findings-types.js";
import { gateTiersText } from "./infra.js";
import { INTENT_EDIT_RULE } from "./pm/rules.js";
import { requiredPrompts } from "./preflight/required-aliases.js";
import { configPromptVars } from "./prompt-config-vars.js";
import {
  parseIncludeEdges,
  referencedVariables,
  syntaxSourceOf,
} from "./prompt-contract-edges.js";
import {
  analyzePromptFragment,
  promptIdentities,
} from "./prompt-contract-graph.js";
import {
  CONFIG_STATIC_PROMPT_VARS,
  canonicalSamples,
} from "./prompt-contract-render.js";
import { PROMPT_VARS } from "./prompt-var-registry.js";
import {
  createEngine,
  effectiveFragment,
  firstAskFragment,
  loadFragment,
} from "./prompts-layers.js";
import { libraryFromLayers } from "./prompts-library.js";
import type { PromptLayer, PromptLibrary } from "./prompts-types.js";
import type { ConfigBundle, ProcessConfig } from "./types.js";

interface PromptTree {
  layers: readonly PromptLayer[];
  engine: ReturnType<typeof createEngine>;
  identities: readonly string[];
  /** A library given no values: it follows literal includes alone. */
  literal: PromptLibrary;
  /** Every variable name the kernel supplies. */
  registered: ReadonlySet<string>;
}

/**
 * The file in `identity`'s literal include closure that does not parse,
 * includes a missing file or reads an `unknown` name. Walks in the library's
 * order, so it stops before any file the library did not reach.
 */
function faultFile(
  tree: PromptTree,
  identity: string,
  unknown: ReadonlySet<string>,
  seen = new Set<string>(),
): string | undefined {
  if (seen.has(identity)) return undefined;
  seen.add(identity);
  const fragment = effectiveFragment(tree.layers, identity);
  if (fragment === undefined) return undefined;
  const syntax = syntaxSourceOf(tree.engine, identity, fragment);
  if (syntax !== undefined) return syntax;
  const includes: string[] = [];
  for (const part of [...fragment.addenda.toReversed(), fragment]) {
    const text = part.text ?? "";
    const edges = parseIncludeEdges(text, tree.identities);
    const { variables } = referencedVariables(tree.engine, identity, text);
    if (edges.missing.length > 0 || variables.some((name) => unknown.has(name)))
      return part.sourceFile;
    includes.push(...edges.literalIncludes);
  }
  for (const child of includes.sort()) {
    const file = faultFile(tree, child, unknown, seen);
    if (file !== undefined) return file;
  }
  return undefined;
}

/** Why no value renders `prompt`, and the file holding the reason. */
function certainFault(
  tree: PromptTree,
  prompt: string,
): { file: string | undefined; reason: string } | undefined {
  let top: string | undefined;
  let unknown: string[] = [];
  let reason: string;
  try {
    top = loadFragment(tree.layers, prompt).identity;
    // The library holds `env` unasked: withheld, no computed include is followed.
    unknown = tree.literal
      .placeholders(top, { env: undefined })
      .filter((name) => !tree.registered.has(name));
    if (unknown.length === 0) return undefined;
    const { definitions } = analyzePromptFragment(
      tree.layers,
      tree.engine,
      top,
      tree.identities,
    )!;
    unknown = unknown.filter(
      (name) => !definitions.declarations.some((entry) => entry.name === name),
    );
    if (unknown.length === 0) return undefined;
    reason = `the variable registry does not know ${unknown.join(", ")}`;
  } catch (error) {
    reason = errorMessage(error);
    const unreadable = (error as NodeJS.ErrnoException).path;
    if (unreadable !== undefined) return { file: unreadable, reason };
  }
  if (top === undefined) return { file: undefined, reason };
  const file =
    faultFile(tree, top, new Set(unknown)) ??
    effectiveFragment(tree.layers, top)?.sourceFile;
  return { file, reason };
}

/** The trial render's values: samples, under what the launch and kernel fix. */
function trialValues(
  configs: ConfigBundle,
  library: PromptLibrary,
): Record<string, unknown> {
  const values = canonicalSamples();
  // Without a sample over it, the library's launch value shows through.
  for (const name of CONFIG_STATIC_PROMPT_VARS) {
    if (name in library.defaults) delete values[name];
  }
  return Object.assign(values, configPromptVars(configs), {
    gate_tiers: gateTiersText(),
    intent_edit_rules: INTENT_EDIT_RULE.text,
    // The configured slow prompt's summary, as the tester turn sees it.
    slow_prompt_summary: artifactSummary(
      configs.run.slowFastGate?.slow?.prompt,
    ),
  });
}

/** The finding for a required prompt no value can render. */
function refusal(
  file: string,
  ref: string,
  identity: string,
  reason: string,
  active: boolean,
): Finding {
  return {
    file,
    key: "required-prompt",
    scope: active ? ("blocking" as const) : ("prompt-contract" as const),
    message: `${ref}: prompt "${identity}" cannot be rendered: ${reason}`,
  };
}

/** Whether a directory contains any file, recursively. */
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

/**
 * Whether a layer carries prompt content: an inline layer's texts/addenda,
 * or any file under its directory. Frozen layers are the shipped snapshot
 * and carry none.
 */
export function layerHasPromptContent(layer: PromptLayer): boolean {
  if (layer.frozen) return false;
  return (
    Object.keys(layer.texts ?? {}).length > 0 ||
    Object.keys(layer.addenda ?? {}).length > 0 ||
    (layer.dir !== undefined && hasFile(layer.dir))
  );
}

/**
 * The required prompts no layer has, naming `processFile`. Only looks the names
 * up: over shipped templates alone, what they render is the lint gate's to check.
 * Active findings have `scope: "blocking"` and inactive ones
 * `scope: "prompt-contract"`; omitting `activeRefs` treats every configured
 * step as active.
 */
export function missingPromptFindings(
  process: ProcessConfig,
  layers: readonly PromptLayer[],
  processFile: string,
  activeRefs?: ReadonlySet<string>,
): Finding[] {
  const findings: Finding[] = [];
  for (const [prompt, { ref, active }] of requiredPrompts(
    process,
    activeRefs,
  )) {
    try {
      loadFragment(layers, prompt);
    } catch (error) {
      findings.push(
        refusal(processFile, ref, prompt, errorMessage(error), active),
      );
    }
  }
  return findings;
}

/**
 * Checks every configured step's prompts, and the resumed variants a later
 * turn would use instead. `processFile` is named when no prompt file exists.
 * Active findings have `scope: "blocking"` and inactive ones
 * `scope: "prompt-contract"`, as do prompts that only fail their trial render;
 * omitting `activeRefs` treats every configured step as active.
 */
export function requiredPromptFindings(
  configs: ConfigBundle,
  layers: readonly PromptLayer[],
  library: PromptLibrary,
  processFile: string,
  activeRefs?: ReadonlySet<string>,
): Finding[] {
  const tree: PromptTree = {
    layers,
    engine: createEngine(layers),
    identities: promptIdentities(layers),
    literal: libraryFromLayers(layers, {}),
    registered: new Set([
      ...PROMPT_VARS.map((variable) => variable.name),
      ...Object.keys(library.defaults),
    ]),
  };
  const trial = library.child(trialValues(configs, library));
  const findings: Finding[] = [];
  for (const [prompt, { ref, active }] of requiredPrompts(
    configs.process,
    activeRefs,
  )) {
    const asks = new Set([
      prompt,
      firstAskFragment(library, prompt, "resumed"),
      firstAskFragment(library, prompt, "resumed-denovo"),
    ]);
    for (const identity of asks) {
      const fault = certainFault(tree, identity);
      if (fault !== undefined) {
        findings.push(
          refusal(
            fault.file ?? processFile,
            ref,
            identity,
            fault.reason,
            active,
          ),
        );
        continue;
      }
      try {
        trial.render(identity);
      } catch (error) {
        const top = loadFragment(layers, identity).identity;
        findings.push({
          file: effectiveFragment(layers, top)?.sourceFile ?? processFile,
          key: "required-prompt",
          scope: "prompt-contract",
          message: `${ref}: prompt "${identity}" fails its trial render: ${errorMessage(error)}`,
        });
      }
    }
  }
  return findings;
}

/**
 * The required-prompt findings for a set of layers. When no layer carries
 * prompt content, only the names are looked up; otherwise every required
 * prompt is checked, trial render included. Preflight and reload share this
 * so both gate on the same findings.
 */
export function layerRequiredPromptFindings(
  configs: ConfigBundle,
  layers: readonly PromptLayer[],
  library: PromptLibrary,
  processFile: string,
  activeRefs?: ReadonlySet<string>,
): Finding[] {
  if (!layers.some(layerHasPromptContent)) {
    return missingPromptFindings(
      configs.process,
      layers,
      processFile,
      activeRefs,
    );
  }
  return requiredPromptFindings(
    configs,
    layers,
    library,
    processFile,
    activeRefs,
  );
}
