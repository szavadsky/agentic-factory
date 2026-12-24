/** Field-file and schema-field bijection contract rule. */

import path from "node:path";

import {
  fieldBijectionProblems,
  fieldDescriptionsFromLibrary,
} from "./field-descriptions.js";
import {
  hashString,
  libraryDefaultsSignature,
  pushFinding,
} from "./prompt-contract-common.js";
import type {
  PromptContractFinding,
  PromptContractModel,
  PromptContractOptions,
} from "./prompt-contract-types.js";

const fieldProblemsCache = new Map<string, string[]>();

function collectFieldProblems(
  options: PromptContractOptions,
  model: PromptContractModel,
): string[] {
  const fragmentsSignature = [...model.fragments.values()]
    .sort((a, b) => a.identity.localeCompare(b.identity))
    .map((fragment) => `${fragment.identity}:${hashString(fragment.text)}`)
    .join("|");
  const signature = `${fragmentsSignature}|${libraryDefaultsSignature(
    options.library,
  )}`;
  const cached = fieldProblemsCache.get(signature);
  if (cached !== undefined) return cached;
  const source = fieldDescriptionsFromLibrary(options.library, {
    allowShippedFallback: false,
  });
  const problems: string[] = [];
  const failedFiles = new Set<string>();
  for (const entry of source.entries()) {
    try {
      source.render(entry.family, entry.field);
    } catch (error) {
      failedFiles.add(entry.file);
      problems.push(
        `rendering field file ${entry.file} failed: ${(error as Error).message}`,
      );
    }
  }
  for (const problem of fieldBijectionProblems(source)) {
    if ([...failedFiles].some((file) => problem.includes(file))) continue;
    problems.push(problem.replace(/^field bijection:\s*/, ""));
  }
  if (fieldProblemsCache.size >= 200) fieldProblemsCache.clear();
  fieldProblemsCache.set(signature, problems);
  return problems;
}

/** Field files and schema fields must be in bijection and render cleanly. */
export function fieldFindings(
  model: PromptContractModel,
  options: PromptContractOptions,
  findings: PromptContractFinding[],
  seen: Set<string>,
): void {
  for (const problem of collectFieldProblems(options, model)) {
    const match = /include\/fields\/[A-Za-z0-9_./-]+/.exec(problem);
    const identity = match?.[0]?.replace(/\.md$/, "");
    const missingFile =
      options.referenceRoot !== undefined && match?.[0] !== undefined
        ? path.join(options.referenceRoot, match[0])
        : match?.[0];
    const file =
      (identity !== undefined
        ? model.fragments.get(identity)?.sourceFile
        : undefined) ??
      missingFile ??
      match?.[0] ??
      "include/fields";
    pushFinding(findings, seen, {
      file,
      rule: "field-bijection",
      ...(identity !== undefined ? { identity } : {}),
      message: problem,
    });
  }
}
