/**
 * The one prompt problem that refuses a launch: a prompt a configured step
 * needs that is certain not to render, whatever its variables hold. A render
 * that fails only on a sample value warns, like every other contract finding.
 */

import type { LiquidError } from "liquidjs";

import { errorMessage } from "../core/text.js";
import type { Finding } from "./findings-types.js";
import { requiredPrompts } from "./preflight/required-aliases.js";
import {
  deadInclude,
  parseIncludeEdges,
  referencedVariables,
  syntaxSourceOf,
} from "./prompt-contract-edges.js";
import { analyzePromptFragment } from "./prompt-contract-graph.js";
import { canonicalSamples } from "./prompt-contract-render.js";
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
import type { ProcessConfig } from "./types.js";

interface PromptTree {
  layers: readonly PromptLayer[];
  engine: ReturnType<typeof createEngine>;
  identities: readonly string[];
  /** The library defaults under the sample values: every name the kernel knows. */
  values: Readonly<Record<string, unknown>>;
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
 * `top` and the fragments its literal includes reach, which every render reads.
 * `sampled` also follows the computed includes the sample values select.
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
    if (!sampled) continue;
    for (const edge of fragment.textComputed) {
      const value = tree.values[edge.variable];
      if (value === undefined || value === "") continue;
      const name = normalizeIdentity(`${edge.prefix}${value}${edge.suffix}`);
      reach({
        identity: `include/${name}`,
        from: computedFile(tree, fragment, edge),
        via: edge.variable,
      });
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
 * The closure fragment, and its file, holding the text LiquidJS failed on. An
 * undefined-variable error names no file, only the template text it was in.
 */
function failingPart(
  members: readonly Member[],
  error: Error,
): { fragment?: PromptFragmentInfo; file?: string } {
  // The library rewraps render errors, keeping LiquidJS's as the cause.
  const { token } = (error.cause ?? error) as Partial<LiquidError>;
  if (token === undefined) return {};
  const fragment = members.find(
    (member) =>
      member.fragment !== undefined &&
      normalizeDefinedGuards(member.fragment.text) === token.input,
  )?.fragment;
  if (fragment === undefined) return { file: token.file };
  // Guard rewriting shifts offsets, so raw ones are mapped the same way.
  const rewritten = (end: number) =>
    normalizeDefinedGuards(fragment.text.slice(0, end)).length;
  const starts = addendumOffsets(fragment.base, fragment.addenda);
  const addendum = fragment.addenda.find(
    ({ text }, index) =>
      token.begin >= rewritten(starts[index]!) &&
      token.begin < rewritten(starts[index]! + text.length),
  );
  return { fragment, file: (addendum ?? fragment).sourceFile };
}

/** The file and variables behind a render that failed on sample values only. */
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
  if (property !== undefined) return { file, variables: [property] };
  // A filter or dynamic include rejected a value: name what that fragment reads.
  const reader = failed.fragment ?? members[0]?.fragment;
  return { file, variables: reader?.variables ?? [] };
}

/**
 * Renders every configured step's prompts, and the resumed variants a later
 * turn would use instead. `processFile` is named when no prompt file exists.
 * A prompt that fails only on a sample value warns with
 * `scope: "prompt-contract"` instead of refusing.
 */
export function requiredPromptFindings(
  process: ProcessConfig,
  layers: readonly PromptLayer[],
  library: PromptLibrary,
  processFile: string,
): Finding[] {
  const samples = canonicalSamples();
  const sampled = library.child(samples);
  const tree: PromptTree = {
    layers,
    engine: createEngine(layers),
    identities: library.identities?.() ?? [],
    values: promptContext([library.defaults], samples),
    fragments: new Map(),
  };
  const findings: Finding[] = [];
  for (const [prompt, ref] of requiredPrompts(process)) {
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
          // With no variable to blame, no value renders it either.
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
