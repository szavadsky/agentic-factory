/**
 * The one prompt problem that refuses a launch: a prompt a configured step
 * needs that is certain not to render with the values the launch's config
 * fixes, whatever its turn variables hold. A render that fails only on a
 * sample value warns, like every other contract finding.
 */

import type { LiquidError } from "liquidjs";

import { errorMessage } from "../core/text.js";
import { artifactSummary } from "./agent/prepared-context.js";
import type { Finding } from "./findings-types.js";
import { gateTiersText } from "./infra.js";
import { INTENT_EDIT_RULE } from "./pm/rules.js";
import { requiredPrompts } from "./preflight/required-aliases.js";
import { configPromptVars } from "./prompt-config-vars.js";
import {
  deadInclude,
  parseIncludeEdges,
  referencedVariables,
  syntaxSourceOf,
} from "./prompt-contract-edges.js";
import { analyzePromptFragment } from "./prompt-contract-graph.js";
import {
  CONFIG_STATIC_PROMPT_VARS,
  canonicalSamples,
} from "./prompt-contract-render.js";
import type {
  ComputedIncludeEdge,
  PromptFragmentInfo,
} from "./prompt-contract-types.js";
import { normalizeDefinedGuards } from "./prompt-guards.js";
import {
  addendumOffsets,
  createEngine,
  effectiveFragment,
  firstAskFragment,
  loadFragment,
  normalizeIdentity,
  promptContext,
} from "./prompts-layers.js";
import type { PromptLayer, PromptLibrary } from "./prompts-types.js";
import type { ConfigBundle } from "./types.js";

interface PromptTree {
  layers: readonly PromptLayer[];
  engine: ReturnType<typeof createEngine>;
  identities: readonly string[];
  /** The values renders take: every name the kernel knows. */
  values: Readonly<Record<string, unknown>>;
  /** Variables whose value the config fixes; the others hold samples. */
  configured: ReadonlySet<string>;
  /** Fragment analyses shared by every closure walk. */
  fragments: Map<string, PromptFragmentInfo>;
}

/** One fragment of a prompt's include closure. */
interface Member {
  identity: string;
  /** Absent when no layer supplies the fragment. */
  fragment?: PromptFragmentInfo;
  /** Why reading a computed include target failed. */
  error?: NodeJS.ErrnoException;
  /** The file whose include reached it. */
  from?: string;
  /** The variable whose sample value selected the computed include above it. */
  via?: string;
}

interface Defect {
  file: string | undefined;
  reason: string;
  via?: string;
}

/** The file of the last addendum of `fragment` whose text `holds`, else its base file. */
function partFile(
  fragment: PromptFragmentInfo,
  holds: (text: string) => boolean,
): string | undefined {
  const addendum = fragment.addenda.findLast((part) => holds(part.text));
  return addendum === undefined ? fragment.sourceFile : addendum.sourceFile;
}

/** The part of `fragment` holding the computed include `edge`. */
function computedFile(
  tree: PromptTree,
  fragment: PromptFragmentInfo,
  edge: ComputedIncludeEdge,
): string | undefined {
  return partFile(fragment, (text) =>
    parseIncludeEdges(text, tree.identities).computed.some(
      (other) =>
        other.variable === edge.variable &&
        other.prefix === edge.prefix &&
        other.suffix === edge.suffix,
    ),
  );
}

/**
 * The targets the computed includes of `fragment`, reached through `via`,
 * select: the configured ones, and with `sampled` the sample ones too.
 */
function selectedIncludes(
  tree: PromptTree,
  fragment: PromptFragmentInfo,
  via: string | undefined,
  sampled: boolean,
): Member[] {
  const selected: Member[] = [];
  for (const edge of fragment.textComputed) {
    const configured = tree.configured.has(edge.variable);
    if (!configured && !sampled) continue;
    const value = tree.values[edge.variable];
    if (value === undefined || value === "") continue;
    const name = normalizeIdentity(`${edge.prefix}${value}${edge.suffix}`);
    selected.push({
      identity: `include/${name}`,
      from: computedFile(tree, fragment, edge),
      via: configured ? via : edge.variable,
    });
  }
  return selected;
}

/**
 * `top` and the fragments its literal includes and configured computed
 * includes reach, which every render reads. `sampled` also follows the
 * computed includes the sample values select.
 */
function includeClosure(
  tree: PromptTree,
  top: string,
  sampled: boolean,
): Member[] {
  const members: Member[] = [{ identity: top }];
  const seen = new Set([top]);
  const reach = (member: Member): void => {
    if (seen.has(member.identity)) return;
    seen.add(member.identity);
    members.push(member);
  };
  // The list grows while it is walked.
  for (const member of members) {
    let fragment: PromptFragmentInfo | undefined;
    try {
      fragment = analyzePromptFragment(
        tree.layers,
        tree.engine,
        member.identity,
        tree.identities,
        tree.fragments,
      );
    } catch (error) {
      // A target only this value selects: a defect of the sample, not of every render.
      if (member.via === undefined) throw error;
      member.error = error as NodeJS.ErrnoException;
    }
    if (fragment === undefined) continue;
    member.fragment = fragment;
    const via = member.via;
    for (const identity of fragment.literalIncludes) {
      reach({ identity, from: fragment.sourceFile, via });
    }
    for (const target of selectedIncludes(tree, fragment, via, sampled)) {
      reach(target);
    }
  }
  return members;
}

/** A fragment that is absent, does not parse or includes what no value can supply. */
function structuralDefect(
  tree: PromptTree,
  { identity, fragment, error, from, via }: Member,
): Defect | undefined {
  if (fragment === undefined) {
    return {
      file: error?.path ?? from,
      reason: error?.message ?? `Prompt fragment "${identity}" not found`,
      via,
    };
  }
  const syntax = fragment.syntaxError ?? fragment.definitionSyntaxError;
  if (syntax !== undefined) {
    const effective = effectiveFragment(tree.layers, identity)!;
    return {
      file:
        syntaxSourceOf(tree.engine, identity, effective) ?? fragment.sourceFile,
      reason: syntax,
      via,
    };
  }
  const missing = fragment.missingIncludes[0];
  if (missing !== undefined) {
    return {
      file: partFile(fragment, (text) =>
        parseIncludeEdges(text, tree.identities).missing.includes(missing),
      ),
      reason: `Prompt fragment "${missing}" not found`,
      via,
    };
  }
  const dead = deadInclude(fragment.text, tree.identities);
  if (dead === undefined) return undefined;
  return {
    file: partFile(
      fragment,
      (text) => deadInclude(text, tree.identities) === dead,
    ),
    reason: `include ${dead} matches no fragment`,
    via,
  };
}

/** Names the closure reads that neither the kernel nor the top's definitions supply. */
function unknownNames(
  tree: PromptTree,
  members: readonly Member[],
): Defect | undefined {
  const supplied = new Set(
    members[0]?.fragment?.definitions.declarations.map((entry) => entry.name),
  );
  for (const { fragment } of members) {
    for (const name of fragment?.optional ?? []) supplied.add(name);
  }
  const unknown = new Set<string>();
  let first: Member | undefined;
  for (const member of members) {
    for (const name of member.fragment?.variables ?? []) {
      if (name in tree.values || supplied.has(name)) continue;
      unknown.add(name);
      first ??= member;
    }
  }
  const fragment = first?.fragment;
  if (fragment === undefined) return undefined;
  return {
    file: partFile(fragment, (text) =>
      referencedVariables(tree.engine, fragment.identity, text).variables.some(
        (name) => unknown.has(name),
      ),
    ),
    reason: `the variable registry does not know ${[...unknown].join(", ")}`,
    via: first?.via,
  };
}

/** The first thing in `members` that stops a render, apart from what a value does. */
function closureDefect(
  tree: PromptTree,
  members: readonly Member[],
): Defect | undefined {
  for (const member of members) {
    const defect = structuralDefect(tree, member);
    if (defect !== undefined) return defect;
  }
  return unknownNames(tree, members);
}

/** The defect no variable value can repair: `prompt` is certain not to render. */
function certainDefect(tree: PromptTree, prompt: string): Defect | undefined {
  let top: string | undefined;
  try {
    top = loadFragment(tree.layers, prompt).identity;
    return closureDefect(tree, includeClosure(tree, top, false));
  } catch (error) {
    // Unreadable, ambiguous or absent: the read itself fails.
    const { path, message } = error as NodeJS.ErrnoException;
    const unreadable = path ?? /\bopen '([^']+)'/.exec(message)?.[1];
    return {
      file:
        unreadable ??
        (top === undefined
          ? undefined
          : effectiveFragment(tree.layers, top)?.sourceFile),
      reason: message,
    };
  }
}

/**
 * The failing tag, and the closure fragment and file holding it, of a
 * LiquidJS error. An undefined-variable error names no file, only the
 * template text it was in.
 */
function failingPart(
  members: readonly Member[],
  error: Error,
): { tag?: string; fragment?: PromptFragmentInfo; file?: string } {
  // The library rewraps render errors, keeping LiquidJS's as the cause.
  const { token } = (error.cause ?? error) as Partial<LiquidError>;
  if (token === undefined) return {};
  const tag = token.getText();
  const fragment = members.find(
    (member) =>
      member.fragment !== undefined &&
      normalizeDefinedGuards(member.fragment.text) === token.input,
  )?.fragment;
  if (fragment === undefined) return { tag, file: token.file };
  // Guard rewriting shifts offsets, so raw ones are mapped the same way.
  const rewritten = (end: number) =>
    normalizeDefinedGuards(fragment.text.slice(0, end)).length;
  const starts = addendumOffsets(fragment.base, fragment.addenda);
  const addendum = fragment.addenda.find(
    ({ text }, index) =>
      token.begin >= rewritten(starts[index]!) &&
      token.begin < rewritten(starts[index]! + text.length),
  );
  return { tag, fragment, file: (addendum ?? fragment).sourceFile };
}

/** A tag that binds a local to what it reads: `assign`, `capture` or `for`. */
const BINDING =
  /\{%-?\s*(?:assign\s+(\w+)\s*=[\s\S]*?-?%\}|capture\s+(\w+)\s*-?%\}[\s\S]*?\{%-?\s*endcapture\s*-?%\}|for\s+(\w+)\s+in\b[\s\S]*?-?%\})/g;

/** The kernel variables `tag` reads, directly or through a local the closure binds. */
function tagReads(
  tree: PromptTree,
  members: readonly Member[],
  tag: string,
): string[] {
  const reads = (identity: string, text: string): string[] =>
    referencedVariables(tree.engine, identity, text).variables;
  const names = new Set(reads(members[0]!.identity, tag));
  // The set grows while it is walked.
  for (const name of names) {
    for (const { identity, fragment } of members) {
      for (const match of fragment?.text.matchAll(BINDING) ?? []) {
        const [binding, assigned, captured, looped] = match;
        if ((assigned ?? captured ?? looped) !== name) continue;
        const text = looped === undefined ? binding : `${binding}{% endfor %}`;
        for (const read of reads(identity, text)) names.add(read);
      }
    }
  }
  return [...names].filter((name) => name in tree.values).sort();
}

/**
 * The file behind a failed render, and the sample values it failed on: none
 * when the configured values alone fail it.
 */
function sampleFailure(
  tree: PromptTree,
  prompt: string,
  error: Error,
): { file: string | undefined; variables: string[] } {
  const top = loadFragment(tree.layers, prompt).identity;
  const members = includeClosure(tree, top, true);
  const defect = closureDefect(tree, members);
  if (defect?.via !== undefined) {
    return { file: defect.file, variables: [defect.via] };
  }
  const failed = failingPart(members, error);
  const file = failed.file ?? members[0]?.fragment?.sourceFile;
  const property = /^undefined variable: ([^,]+)/.exec(error.message)?.[1];
  let rejected: string[];
  if (property !== undefined) {
    rejected = [property];
  } else {
    // A filter or dynamic include rejected a value: name what the failing tag reads.
    const read =
      failed.tag === undefined ? [] : tagReads(tree, members, failed.tag);
    const reader = failed.fragment ?? members[0]?.fragment;
    rejected = read.length > 0 ? read : (reader?.variables ?? []);
  }
  return {
    file,
    variables: rejected.filter(
      (name) => !tree.configured.has(name.split(".")[0]!),
    ),
  };
}

/** Library defaults standing in until the harness or launch mode decides them. */
const TURN_DECIDED: ReadonlySet<string> = new Set(["slow_gates", "subagents"]);

/** Samples, under the config-static values the launch and the kernel fix. */
function preflightValues(
  configs: ConfigBundle,
  library: PromptLibrary,
): { values: Record<string, unknown>; configured: ReadonlySet<string> } {
  const derived = {
    ...configPromptVars(configs),
    gate_tiers: gateTiersText(),
    intent_edit_rules: INTENT_EDIT_RULE.text,
    // The configured slow prompt's summary, as the tester turn sees it.
    slow_prompt_summary: artifactSummary(
      configs.run.slowFastGate?.slow?.prompt,
    ),
  };
  const configured = new Set(
    [...CONFIG_STATIC_PROMPT_VARS].filter(
      (name) =>
        name in derived ||
        (name in library.defaults && !TURN_DECIDED.has(name)),
    ),
  );
  const values = canonicalSamples();
  // Without a sample over it, the library's own default shows through.
  for (const name of configured) delete values[name];
  return { values: Object.assign(values, derived), configured };
}

/**
 * Renders every configured step's prompts, and the resumed variants a later
 * turn would use instead. `processFile` is named when no prompt file exists.
 * A prompt that fails only on a sample value warns with
 * `scope: "prompt-contract"` instead of refusing.
 */
export function requiredPromptFindings(
  configs: ConfigBundle,
  layers: readonly PromptLayer[],
  library: PromptLibrary,
  processFile: string,
): Finding[] {
  const { values, configured } = preflightValues(configs, library);
  const sampled = library.child(values);
  const tree: PromptTree = {
    layers,
    engine: createEngine(layers),
    identities: library.identities?.() ?? [],
    values: promptContext([library.defaults], values),
    configured,
    fragments: new Map(),
  };
  const findings: Finding[] = [];
  for (const [prompt, ref] of requiredPrompts(configs.process)) {
    const asks = new Set([
      prompt,
      firstAskFragment(library, prompt, "resumed"),
      firstAskFragment(library, prompt, "resumed-denovo"),
    ]);
    for (const identity of asks) {
      const subject = `${ref}: prompt "${identity}"`;
      const defect = certainDefect(tree, identity);
      if (defect !== undefined) {
        findings.push({
          file: defect.file ?? processFile,
          key: "required-prompt",
          message: `${subject} cannot be rendered: ${defect.reason}`,
        });
        continue;
      }
      try {
        sampled.render(identity);
      } catch (error) {
        const { file, variables } = sampleFailure(
          tree,
          identity,
          error as Error,
        );
        const message = errorMessage(error);
        findings.push({
          file: file ?? processFile,
          key: "required-prompt",
          // With no sample value to blame, the launch cannot render it.
          ...(variables.length === 0
            ? { message: `${subject} cannot be rendered: ${message}` }
            : {
                scope: "prompt-contract" as const,
                message: `${subject} does not render with the sample value of ${variables.join(", ")}: ${message}`,
              }),
        });
      }
    }
  }
  return findings;
}
