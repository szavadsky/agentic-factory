/**
 * One turn's ask: prepared inputs leave the wire and become launch-folder
 * files the instruction points at.
 *
 * The role prompt stays on the wire as the static instruction. A variable
 * whose value is prepared evidence (always off-wire, or longer than the
 * inline threshold) is written to the turn's `context/<name>.md` file and its
 * occurrences in the instruction become that file's absolute path. The ask
 * ends with the overlayable `launch-folder` block naming the folder, its
 * manifest, the outcome and the validation command.
 */

import path from "node:path";
import type { PromptLibrary } from "../prompts.js";
import { shellQuote } from "../../core/shell-quote.js";
import type {
  PreparedFolderAsk,
  RecordsRedactor,
  ReferencedChange,
} from "./launch-folder-types.js";
import {
  artifactContextFile,
  isPlaceholderValue,
  preparedContextVarSpecs,
} from "./prepared-context.js";

/** Non-evidence variables over this many UTF-8 bytes become context files. */
const PREPARED_FILE_MIN_BYTES = 512;

export const LAUNCH_FOLDER_TEMPLATE = "launch-folder";

/**
 * Variables that are prepared evidence by kind, whatever their size: the
 * filled outcome example, diffs, concerns, findings and gate records.
 */
const ALWAYS_OFF_WIRE = new Set([
  "base_gates",
  "checks_result",
  "concerns",
  "conflicts",
  "current_infra",
  "dep_findings",
  "digest",
  "env_notes",
  "existing_tasks",
  "findings",
  "fix_dispositions",
  "follow_up_reviews",
  "gate_results",
  "incident_evidence",
  "milestone_limits",
  "open_concerns",
  "outcome_schema",
  "plan_checks",
  "plan_diff",
  "plan_notes",
  "prior_concerns",
  "prior_findings",
  "repair",
  "stalls",
  "steer",
  "steers",
  "steers_index",
  "task_frontmatter",
  "technical_findings",
]);

/** UTF-8 byte length of a string. */
function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Converts the caller's used-variable list to a lookup set, if given. */
function usedVariables(
  variables: readonly string[] | undefined,
): ReadonlySet<string> | undefined {
  return variables === undefined ? undefined : new Set(variables);
}

/**
 * The prepared inputs a rendered prompt carries: string variables over the
 * threshold, or evidence variables by kind, whose exact value the prompt
 * contains.
 */
function preparedSections(
  prompt: string,
  values: Readonly<Record<string, unknown>>,
  usedVariables?: ReadonlySet<string>,
): { name: string; value: string }[] {
  const sections: { name: string; value: string }[] = [];
  const seen = new Set<string>();
  for (const name of Object.keys(values).sort()) {
    if (usedVariables !== undefined && !usedVariables.has(name)) continue;
    const value = values[name];
    if (typeof value !== "string" || value === "" || seen.has(value)) continue;
    if (!prompt.includes(value)) continue;
    if (ALWAYS_OFF_WIRE.has(name)) {
      if (isPlaceholderValue(value)) continue;
    } else if (utf8Bytes(value) <= PREPARED_FILE_MIN_BYTES) {
      continue;
    }
    seen.add(value);
    sections.push({ name, value });
  }
  return sections;
}

/** Replaces one prepared value with its file path, keeping short values word-bounded. */
function replacePreparedValue(
  text: string,
  value: string,
  reference: string,
): string {
  if (value === "" || !text.includes(value)) return text;
  if (utf8Bytes(value) >= 12) return text.split(value).join(reference);
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const before = /^[A-Za-z0-9_]/.test(value) ? "(?<![A-Za-z0-9_])" : "";
  const after = /[A-Za-z0-9_]$/.test(value) ? "(?![A-Za-z0-9_])" : "";
  return text.replace(
    new RegExp(`${before}${escaped}${after}`, "g"),
    () => reference,
  );
}

/**
 * Writes each artifact body the prompt references by its derived path variable
 * to the context file that path names.
 */
function writeReferencedArtifacts(
  files: Record<string, string>,
  prompt: string,
  values: Readonly<Record<string, unknown>>,
  used: ReadonlySet<string> | undefined,
  redact: RecordsRedactor,
  target: { folderPath: string; step: string },
): void {
  for (const spec of preparedContextVarSpecs()) {
    const value = values[spec.artifact];
    if (typeof value !== "string" || value === "" || isPlaceholderValue(value))
      continue;
    const absolute = artifactContextFile(
      target.folderPath,
      target.step,
      spec.artifact,
    );
    if (!prompt.includes(absolute) && !used?.has(spec.path)) continue;
    files[path.posix.join("context", `${spec.artifact}.md`)] ??= redact(
      value,
      files,
    );
  }
}

/** Renders one ask's instruction and the context files its prepared values need. */
export function renderPreparedAsk(
  prompt: string,
  values: Readonly<Record<string, unknown>>,
  options: {
    folderPath: string;
    manifestPath: string;
    step: string;
    outcomePath: string;
    validationCommand: string;
    /** When true, the validation script checks outcome plus all step deliverables with no trailing arg. */
    hasExtraDeliverables?: boolean;
    library: PromptLibrary;
    variables?: readonly string[];
    /** Referenced files changed since the owner's last delivered launch. */
    changes?: readonly ReferencedChange[];
    redact?: RecordsRedactor;
  },
): PreparedFolderAsk {
  const used = usedVariables(options.variables);
  const sections = preparedSections(prompt, values, used);
  const longestFirst = [...sections].sort(
    (a, b) =>
      utf8Bytes(b.value) - utf8Bytes(a.value) || a.name.localeCompare(b.name),
  );
  const files: Record<string, string> = {};
  const redact: RecordsRedactor = options.redact ?? ((text) => text);
  const byName = new Map<string, string>();
  for (const section of sections) {
    const relative = path.posix.join("context", `${section.name}.md`);
    const absolute = path.join(
      options.folderPath,
      "steps",
      options.step,
      relative,
    );
    files[relative] = redact(section.value, files);
    byName.set(section.name, absolute);
  }
  let instruction = prompt;
  for (const section of longestFirst) {
    const file = byName.get(section.name);
    if (file === undefined) continue;
    const firstOccurrence = prompt.indexOf(section.value);
    const occursExactlyOnce =
      firstOccurrence !== -1 &&
      prompt.indexOf(section.value, firstOccurrence + section.value.length) ===
        -1;
    if (
      utf8Bytes(section.value) > PREPARED_FILE_MIN_BYTES ||
      occursExactlyOnce
    ) {
      instruction = replacePreparedValue(instruction, section.value, file);
    }
  }
  writeReferencedArtifacts(files, prompt, values, used, redact, options);
  const validateInvocation =
    options.validationCommand === ""
      ? ""
      : options.hasExtraDeliverables
        ? options.validationCommand
        : `${options.validationCommand} ${shellQuote(options.outcomePath)}`;
  const changedRefs = (options.changes ?? []).map((change, index) => {
    const relative = path.posix.join(
      "context",
      "changes",
      `${index + 1}-${path.basename(change.path)}.diff`,
    );
    files[relative] = redact(change.diff, files);
    const diffFile = path.join(
      options.folderPath,
      "steps",
      options.step,
      relative,
    );
    return `- \`${redact(change.path, files)}\`: \`${diffFile}\``;
  });
  const folderVars: Record<string, unknown> = {
    ...values,
    launch_folder: options.folderPath,
    launch_manifest: options.manifestPath,
    outcome_path: options.outcomePath,
    validate_invocation: validateInvocation,
    changed_refs: changedRefs.join("\n"),
  };
  const block = redact(
    options.library.render(LAUNCH_FOLDER_TEMPLATE, folderVars).trimEnd(),
    files,
  );
  const filled = redact(instruction.trimEnd(), files);
  return {
    instruction: block === "" ? filled : `${filled}\n\n${block}`,
    files,
  };
}
