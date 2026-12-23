/** Prefix, include-variable, prose and registry contract rules. */

import { fileOf, pushFinding } from "./prompt-contract-common.js";
import {
  backtickedNames,
  toneProblems,
} from "./prompt-contract-definitions.js";
import {
  alternateSamples,
  CONFIG_STATIC_PROMPT_VARS,
  canonicalSamples,
  computedValuesByVariable,
  renderFragmentText,
} from "./prompt-contract-render.js";
import type {
  IncludeContract,
  PromptContractFinding,
  PromptContractModel,
  PromptContractOptions,
  PromptFragmentInfo,
} from "./prompt-contract-types.js";
import { maskLiquidBlocks } from "./prompt-guards.js";
import { PROMPT_VARS } from "./prompt-var-registry.js";
import type { createEngine } from "./prompts-layers.js";
import { kernelSchemaFileNames } from "./schemas.js";

type Engine = ReturnType<typeof createEngine>;

function collectPrefixReferences(
  model: PromptContractModel,
  root: string,
): Map<string, string> {
  const references = new Map<string, string>();
  for (const identity of model.chains.get(root) ?? [root]) {
    const part = model.fragments.get(identity);
    if (part === undefined) continue;
    const names =
      identity === root
        ? part.bodyVariables
        : part.kind === "include"
          ? part.bodyVariables
          : [];
    for (const name of names) {
      if (!references.has(name)) references.set(name, fileOf(part));
    }
  }
  return references;
}

function pushLaunchReferenceFindings(
  registry: ReadonlyMap<string, string>,
  root: string,
  references: ReadonlyMap<string, string>,
  findings: PromptContractFinding[],
  seen: Set<string>,
): number {
  let count = 0;
  for (const [name, file] of references) {
    if (registry.get(name) !== "launch") continue;
    if (CONFIG_STATIC_PROMPT_VARS.has(name)) continue;
    count += 1;
    pushFinding(findings, seen, {
      file,
      rule: "prefix",
      identity: root,
      message: `launch-level variable "${name}" is referenced before the definitions block of ${root}`,
    });
  }
  return count;
}

function comparePrefixRenders(
  engine: Engine,
  options: PromptContractOptions,
  root: string,
  fragment: PromptFragmentInfo,
  baseVars: Readonly<Record<string, unknown>>,
  altVars: Readonly<Record<string, unknown>>,
  launchFindings: number,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  try {
    const text = fragment.definitions.prefix;
    const first = renderFragmentText(
      engine,
      options.library,
      fragment,
      baseVars,
      text,
    );
    const second = renderFragmentText(
      engine,
      options.library,
      fragment,
      altVars,
      text,
    );
    if (first !== second && launchFindings === 0) {
      pushFinding(findings, seen, {
        file: fileOf(fragment),
        rule: "prefix",
        identity: root,
        message: `rendered prefix of ${root} differs between two sample renders; static text must precede the definitions block`,
      });
    }
  } catch (error) {
    if (fragment.syntaxError === undefined) {
      pushFinding(findings, seen, {
        file: fileOf(fragment),
        rule: "syntax",
        identity: root,
        message: `rendering the prefix of ${root} failed: ${(error as Error).message}`,
      });
    }
  }
}

/** Launch-level references and render comparison for prefix-friendly tops. */
export function prefixFindings(
  engine: Engine,
  model: PromptContractModel,
  options: PromptContractOptions,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  const baseSamples = options.samples ?? canonicalSamples();
  const computed = computedValuesByVariable(model.fragments.values());
  const altSamples = alternateSamples(baseSamples, computed);
  const baseVars = { ...baseSamples };
  const altVars = { ...altSamples };
  const registry = new Map(
    PROMPT_VARS.map((entry) => [entry.name, entry.level]),
  );
  for (const root of model.roots) {
    if (model.exempt.has(root)) continue;
    const fragment = model.fragments.get(root);
    if (fragment === undefined) continue;
    if (
      fragment.variant !== "initial" &&
      fragment.variant !== "resumed-denovo"
    ) {
      continue;
    }
    if (fragment.definitions.start === undefined) continue;
    const launchFindings = pushLaunchReferenceFindings(
      registry,
      root,
      collectPrefixReferences(model, root),
      findings,
      seen,
    );
    comparePrefixRenders(
      engine,
      options,
      root,
      fragment,
      baseVars,
      altVars,
      launchFindings,
      findings,
      seen,
    );
  }
}

function includeVariableMessage(
  model: PromptContractModel,
  include: IncludeContract,
  name: string,
): string | undefined {
  if (include.guarded.includes(name)) {
    return include.superset.includes(name)
      ? undefined
      : `include ${include.identity} references "${name}" under defined() but no top chain defines it`;
  }
  if (include.intersection.includes(name)) return undefined;
  if (include.superset.includes(name)) {
    const missing = include.chains.filter(
      (root) => !(model.defined.get(root)?.has(name) ?? false),
    );
    return `include ${include.identity} references "${name}" which top chains do not all define (missing: ${missing.join(", ")}); guard it with defined(${name}) or define it in every chain`;
  }
  return `include variable "${name}" is defined by no top chain reaching ${include.identity} (${include.chains.join(", ")})`;
}

/** Include variable rules: intersection for plain use, superset for guarded use. */
export function includeVariableFindings(
  model: PromptContractModel,
  includes: readonly IncludeContract[],
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  for (const include of includes) {
    if (include.chains.length === 0) continue;
    const file = fileOf(model.fragments.get(include.identity));
    for (const name of include.variables) {
      const message = includeVariableMessage(model, include, name);
      if (message === undefined) continue;
      pushFinding(findings, seen, {
        file,
        rule: "include-variable",
        identity: include.identity,
        message,
      });
    }
  }
}

function chainDeclaredNames(
  model: PromptContractModel,
  chain: readonly string[],
): Set<string> {
  const declared = new Set<string>();
  for (const identity of chain) {
    const declarations =
      model.fragments.get(identity)?.definitions.declarations ?? [];
    for (const declaration of declarations) declared.add(declaration.name);
  }
  return declared;
}

/**
 * Names any non-message top chain declares. A message is appended to such a
 * top's conversation, so it may use the names that top declares.
 */
function recipientDeclaredNames(model: PromptContractModel): Set<string> {
  const declared = new Set<string>();
  for (const root of model.roots) {
    if (model.fragments.get(root)?.variant === "message") continue;
    const chain = model.chains.get(root) ?? [root];
    for (const name of chainDeclaredNames(model, chain)) declared.add(name);
  }
  return declared;
}

function proseFragmentFindings(
  fragment: PromptFragmentInfo,
  artifactVars: Readonly<Record<string, string>>,
  declared: ReadonlySet<string>,
  referable: ReadonlySet<string>,
  checkProse: boolean,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  const file = fileOf(fragment);
  for (const name of fragment.variables) {
    const artifact = artifactVars[name];
    if (artifact === undefined) continue;
    pushFinding(findings, seen, {
      file,
      rule: "hydration",
      identity: fragment.identity,
      message: `variable "${name}" carries the body of ${artifact}; reference it by path instead`,
    });
  }
  if (checkProse) {
    const proseText =
      fragment.kind === "top" ? fragment.definitions.prefix : fragment.text;
    for (const problem of toneProblems(proseText, declared)) {
      pushFinding(findings, seen, {
        file,
        rule: "tone",
        identity: fragment.identity,
        message: `${fragment.identity}: ${problem}`,
      });
    }
    for (const name of backtickedNames(proseText)) {
      if (referable.has(name)) continue;
      pushFinding(findings, seen, {
        file,
        rule: "undefined-name",
        identity: fragment.identity,
        message: `${fragment.identity}: backticked name "${name}" is declared by no definitions block in a chain reaching it`,
      });
    }
  }
}

/** Hydration rules over every top chain; tone and backticked-name rules over non-exempt ones. */
export function proseFindings(
  model: PromptContractModel,
  options: PromptContractOptions,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  const artifactVars = options.artifactVars ?? {};
  const literalNames = options.literalNames ?? [];
  const recipientNames = recipientDeclaredNames(model);
  for (const root of model.roots) {
    const exempt = model.exempt.has(root);
    const chain = model.chains.get(root) ?? [root];
    const declared = chainDeclaredNames(model, chain);
    const referable = new Set([
      ...literalNames,
      ...declared,
      ...(model.fragments.get(root)?.variant === "message"
        ? recipientNames
        : []),
    ]);
    for (const identity of chain) {
      const fragment = model.fragments.get(identity);
      if (fragment === undefined) continue;
      proseFragmentFindings(
        fragment,
        artifactVars,
        declared,
        referable,
        !exempt,
        findings,
        seen,
      );
    }
  }
}

function registeredVariables(
  findings: PromptContractFinding[],
  seen: Set<string>,
): Map<string, string> {
  const registryFile = "src/kernel/prompt-var-registry.ts";
  const registered = new Map<string, string>();
  for (const entry of PROMPT_VARS) {
    if (registered.has(entry.name)) {
      pushFinding(findings, seen, {
        file: registryFile,
        rule: "registry",
        message: `variable "${entry.name}" is registered twice`,
      });
    }
    registered.set(entry.name, entry.level);
    if (!entry.meaning.trim()) {
      pushFinding(findings, seen, {
        file: registryFile,
        rule: "registry",
        message: `variable "${entry.name}" has an empty meaning`,
      });
    }
  }
  return registered;
}

function unknownRootVariableFindings(
  model: PromptContractModel,
  root: string,
  registered: ReadonlyMap<string, string>,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  const fragment = model.fragments.get(root);
  if (fragment === undefined) return;
  const declared = chainDeclaredNames(model, model.chains.get(root) ?? [root]);
  for (const name of fragment.variables) {
    if (registered.has(name) || declared.has(name)) continue;
    pushFinding(findings, seen, {
      file: fileOf(fragment),
      rule: "registry",
      identity: root,
      message: `${root} references "${name}" which is not registered and not declared in its definitions block`,
    });
  }
}

function registryUsageFindings(
  model: PromptContractModel,
  registered: ReadonlyMap<string, string>,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  const used = new Set<string>();
  for (const fragment of model.fragments.values()) {
    for (const name of fragment.variables) used.add(name);
    for (const name of fragment.definitionVariables) used.add(name);
  }
  for (const name of registered.keys()) {
    if (used.has(name)) continue;
    pushFinding(findings, seen, {
      file: "src/kernel/prompt-var-registry.ts",
      rule: "registry",
      message: `variable "${name}" is registered but no template fragment references it`,
    });
  }
  for (const root of model.roots) {
    unknownRootVariableFindings(model, root, registered, findings, seen);
  }
}

function registrySampleFindings(
  model: PromptContractModel,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  const registryFile = "src/kernel/prompt-var-registry.ts";
  const byName = new Set(model.fragments.keys());
  for (const fragment of model.fragments.values()) {
    for (const edge of fragment.computed) {
      const entry = PROMPT_VARS.find(
        (candidate) => candidate.name === edge.variable,
      );
      if (entry === undefined || entry.sample === "") continue;
      if (edge.values.includes(entry.sample)) continue;
      const concrete = `${edge.prefix}${entry.sample}${edge.suffix}`;
      if (byName.has(`include/${concrete}`)) continue;
      pushFinding(findings, seen, {
        file: registryFile,
        rule: "registry",
        message: `variable "${entry.name}" sample "${entry.sample}" does not resolve for include pattern "${edge.prefix}*${edge.suffix}" (missing "include/${concrete}")`,
      });
    }
  }
}

/** Registry hygiene: uniqueness, usage, unknowns and computed samples. */
export function registryFindings(
  model: PromptContractModel,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  const registered = registeredVariables(findings, seen);
  registryUsageFindings(model, registered, findings, seen);
  registrySampleFindings(model, findings, seen);
}

const SCHEMA_FILE_REFERENCE =
  /\{\{-?\s*schemas_dir\s*-?\}\}\s*\/\s*([A-Za-z0-9_.-]+\.schema\.json)/g;

/** Templates name only schema files the kernel writes under `{{ schemas_dir }}/`. */
export function schemaReferenceFindings(
  model: PromptContractModel,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  const written = new Set(kernelSchemaFileNames());
  for (const fragment of model.fragments.values()) {
    const scan = maskLiquidBlocks(fragment.text);
    for (const match of scan.matchAll(SCHEMA_FILE_REFERENCE)) {
      const file = match[1];
      if (file === undefined || written.has(file)) continue;
      const sourceFile = fragment.addenda.find((addendum) =>
        maskLiquidBlocks(addendum.text).includes(match[0]),
      )?.sourceFile;
      pushFinding(findings, seen, {
        file: sourceFile ?? fileOf(fragment),
        rule: "schema-reference",
        identity: fragment.identity,
        message: `${fragment.identity} names schema file "${file}" under schemas_dir, which the kernel does not write`,
      });
    }
  }
}
