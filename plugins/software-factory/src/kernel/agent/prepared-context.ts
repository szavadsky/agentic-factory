/**
 * Launch-folder context files for artifact-body prompt variables: the body
 * lands in `steps/<step>/context/<name>.md` while prompts name its path and a
 * one-line summary, never pasting the body.
 */

import path from "node:path";
import { packageArtifactVars } from "../prompt-contract-config.js";
import { defineLazyPromptVar } from "../prompts-library.js";
import type { PreparedContextVarSpec } from "./launch-folder-types.js";

/** Values that mean "nothing prepared"; they stay inline without a file. */
const PLACEHOLDER_VALUES: ReadonlySet<string> = new Set([
  "none",
  "none recorded",
  "not recorded",
  "no checks run",
  "no slow gate ran",
  "pass",
  "true",
  "false",
  "unknown",
]);

/** Whether a prepared value names no real content. */
export function isPlaceholderValue(text: string): boolean {
  return PLACEHOLDER_VALUES.has(text.trim().toLowerCase());
}

/**
 * Artifact vars whose path/summary come from an existing path variable or
 * explicit caller values: `infra_path`, `digest_path`/`digest_summary`,
 * `steer_path`/`steer_summary`, and the retired turn-map sections.
 */
const EXPLICIT_VARS: ReadonlySet<string> = new Set([
  "context_map_sections",
  "current_infra",
  "digest",
  "steer",
]);

/** Path variable names that differ from `${artifact}_path`. */
const PATH_VAR_NAMES: Record<string, string> = {
  outcome_schema: "outcome_example_path",
};

/** Artifact vars that only need a path: no summary, or `steers_index` is it. */
const PATH_ONLY: ReadonlySet<string> = new Set([
  "outcome_schema",
  "steers",
  "consult_ask",
]);

/** Every derived path/summary variable for the artifact-body prompt vars. */
export function preparedContextVarSpecs(): PreparedContextVarSpec[] {
  return Object.keys(packageArtifactVars())
    .sort()
    .filter((artifact) => !EXPLICIT_VARS.has(artifact))
    .map((artifact) => ({
      artifact,
      path: PATH_VAR_NAMES[artifact] ?? `${artifact}_path`,
      ...(PATH_ONLY.has(artifact) ? {} : { summary: `${artifact}_summary` }),
    }));
}

/** Every derived variable name a prompt can reference. */
export function preparedContextVarNames(): string[] {
  return preparedContextVarSpecs().flatMap((spec) =>
    spec.summary === undefined ? [spec.path] : [spec.path, spec.summary],
  );
}

/** Default values for every derived variable: empty paths, `"none"` summaries. */
export function preparedContextDefaults(): Record<string, string> {
  const defaults: Record<string, string> = {};
  for (const spec of preparedContextVarSpecs()) {
    defaults[spec.path] = "";
    if (spec.summary !== undefined) defaults[spec.summary] = "none";
  }
  defaults.steer_path = "";
  defaults.steer_summary = "none";
  defaults.digest_summary = "none";
  defaults.ladder_reasons = "";
  defaults.repair_findings = "";
  return defaults;
}

/** Absolute path of the launch-folder context file carrying one artifact body. */
export function artifactContextFile(
  folderPath: string,
  step: string,
  artifact: string,
): string {
  return path.join(folderPath, "steps", step, "context", `${artifact}.md`);
}

/** Caps one summary line at 160 characters, ending with an ellipsis when cut. */
export function cappedLine(line: string): string {
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

/**
 * A deterministic one-line summary of a prepared body: its first line that is
 * not a heading (else its first heading), plus the line count when longer.
 */
export function artifactSummary(value: unknown): string {
  if (typeof value !== "string") return "none";
  const lines = value
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const body = lines.filter((line) => !line.startsWith("#"));
  const first = body[0] ?? lines[0];
  if (first === undefined) return "none";
  const clean = first.replace(/^(?:#+|[-*])\s*/, "").replace(/\s+/g, " ");
  const head = cappedLine(clean);
  return body.length > 1 ? `${head} (${body.length} lines)` : head;
}

/** Defines the derived path/summary variables on a prompt scope. */
export function definePreparedContextVars(
  target: Record<string, unknown>,
  options: {
    folderPath: string;
    step: string;
    read: (artifact: string) => unknown;
  },
): void {
  for (const spec of preparedContextVarSpecs()) {
    const file = artifactContextFile(
      options.folderPath,
      options.step,
      spec.artifact,
    );
    defineLazyPromptVar(target, spec.path, () => {
      const body = options.read(spec.artifact);
      return typeof body === "string" &&
        body.trim() !== "" &&
        !isPlaceholderValue(body)
        ? file
        : "";
    });
    if (spec.summary !== undefined) {
      defineLazyPromptVar(target, spec.summary, () =>
        artifactSummary(options.read(spec.artifact)),
      );
    }
  }
}
