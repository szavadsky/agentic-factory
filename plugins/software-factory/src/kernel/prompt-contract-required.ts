/**
 * The one prompt problem that refuses a launch: a prompt a configured step
 * needs that cannot be rendered at all. Every other contract finding warns.
 */

import { errorMessage } from "../core/text.js";
import type { Finding } from "./findings-types.js";
import { requiredPrompts } from "./preflight/required-aliases.js";
import {
  parseIncludeEdges,
  referencedVariables,
  syntaxSourceOf,
} from "./prompt-contract-edges.js";
import { canonicalSamples } from "./prompt-contract-render.js";
import { KERNEL_MESSAGE_PROMPTS } from "./prompt-dry-run-names.js";
import {
  createEngine,
  effectiveFragment,
  firstAskFragment,
} from "./prompts-layers.js";
import type { PromptLayer, PromptLibrary } from "./prompts-types.js";
import type { ProcessConfig } from "./types.js";

const SAMPLE_VALUE_ERROR =
  /^(?:Missing required prompt variables for "[^"]*": |undefined variable: )/;

/** The file in `identity`'s include closure holding a syntax error, a dead include or a use of a `missing` variable. */
function brokenFile(
  engine: ReturnType<typeof createEngine>,
  layers: readonly PromptLayer[],
  identities: readonly string[],
  identity: string,
  missing: ReadonlySet<string>,
  seen: Set<string>,
): string | undefined {
  if (seen.has(identity)) return undefined;
  seen.add(identity);
  const fragment = effectiveFragment(layers, identity);
  if (fragment === undefined) return undefined;
  const syntax = syntaxSourceOf(engine, identity, fragment);
  if (syntax !== undefined) return syntax;
  const includes: string[] = [];
  for (const part of [fragment, ...fragment.addenda]) {
    const text = part.text ?? "";
    const edges = parseIncludeEdges(text, identities);
    if (
      edges.problems.length > 0 ||
      referencedVariables(engine, identity, text).variables.some((name) =>
        missing.has(name),
      )
    )
      return part.sourceFile;
    includes.push(...edges.includes);
  }
  for (const child of includes) {
    const file = brokenFile(engine, layers, identities, child, missing, seen);
    if (file !== undefined) return file;
  }
  return undefined;
}

/** The file the operator has to fix for a failed render of `prompt`. */
function fileToFix(
  layers: readonly PromptLayer[],
  library: PromptLibrary,
  prompt: string,
  error: unknown,
): string | undefined {
  const { path, message } = error as NodeJS.ErrnoException;
  const unreadable = path ?? /\bopen '([^']+)'/.exec(message)?.[1];
  if (unreadable !== undefined) return unreadable;
  const tops = prompt.includes("/")
    ? [prompt]
    : [`top/initial/${prompt}`, `top/messages/${prompt}`];
  const engine = createEngine(layers);
  const identities = library.identities?.() ?? [];
  const missing = new Set(
    /^Missing required prompt variables for "[^"]*": (.+)$/
      .exec(message)?.[1]
      ?.split(", "),
  );
  const seen = new Set<string>();
  for (const top of tops) {
    const file = brokenFile(engine, layers, identities, top, missing, seen);
    if (file !== undefined) return file;
  }
  const rendering = /file:(.+?), line:\d+/.exec(message)?.[1];
  if (rendering !== undefined) return rendering;
  for (const top of tops) {
    const file = effectiveFragment(layers, top)?.sourceFile;
    if (file !== undefined) return file;
  }
  return undefined;
}

/**
 * Renders every configured step's prompts, and the resumed variants a later
 * turn would use instead. `processFile` is named when no prompt file exists.
 * A kernel message template failing only on a sample value warns with
 * `scope: "prompt-contract"` instead of refusing.
 */
export function requiredPromptFindings(
  process: ProcessConfig,
  layers: readonly PromptLayer[],
  library: PromptLibrary,
  processFile: string,
): Finding[] {
  const sampled = library.child(canonicalSamples());
  const findings: Finding[] = [];
  for (const [prompt, ref] of requiredPrompts(process)) {
    let identity = prompt;
    try {
      sampled.render(identity);
      for (const variant of ["resumed", "resumed-denovo"] as const) {
        identity = firstAskFragment(library, prompt, variant);
        if (identity !== prompt) sampled.render(identity);
      }
    } catch (error) {
      const message = errorMessage(error);
      const sampleValue =
        KERNEL_MESSAGE_PROMPTS.includes(prompt) &&
        SAMPLE_VALUE_ERROR.test(message);
      findings.push({
        file: fileToFix(layers, library, identity, error) ?? processFile,
        key: "required-prompt",
        message: `${ref}: prompt "${identity}" cannot be rendered: ${message}`,
        ...(sampleValue ? { scope: "prompt-contract" as const } : {}),
      });
    }
  }
  return findings;
}
