/** Field files against schema fields: bijection, rendering and offered values. */

import path from "node:path";

import {
  fieldBijectionProblems,
  fieldDescriptionsFromLibrary,
  narrowedFieldOffers,
} from "./field-descriptions.js";
import type {
  FieldDescriptionSource,
  NarrowedFieldOffer,
} from "./field-descriptions-types.js";
import {
  hashString,
  libraryDefaultsSignature,
  pushFinding,
} from "./prompt-contract-common.js";
import { offeredOutcomeSchemaVariants } from "./invocation-schema.js";
import type {
  PromptContractFinding,
  PromptContractModel,
  PromptContractOptions,
} from "./prompt-contract-types.js";

const fieldProblemsCache = new Map<string, string[]>();

let outcomeOffersCache: NarrowedFieldOffer[] | undefined;

/** Each distinct way an outcome field's enum is narrowed for some turn. */
function outcomeOffers(): NarrowedFieldOffer[] {
  outcomeOffersCache ??= [
    ...new Map(
      offeredOutcomeSchemaVariants()
        .flatMap((schema) => narrowedFieldOffers(schema, "outcome"))
        .map((offer) => [
          `${offer.family}/${offer.field}\0${offer.offered.join()}`,
          offer,
        ]),
    ).values(),
  ];
  return outcomeOffersCache;
}

/** Field texts that name, as a whole word, a value their turn is refused. */
function refusedValueProblems(source: FieldDescriptionSource): string[] {
  return outcomeOffers().flatMap(({ family, field, offered, refused }) => {
    const file = `include/fields/${family}/${field}.md`;
    let text: string | undefined;
    try {
      text = source.render(family, field, offered);
    } catch (error) {
      return [
        `rendering field file ${file} failed: ${(error as Error).message}`,
      ];
    }
    const words = new Set(text?.match(/[\w-]+/g));
    return refused
      .filter((value) => words.has(value))
      .map(
        (value) =>
          `${file}: field "${field}" names "${value}" for a turn that is not offered it`,
      );
  });
}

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
  problems.push(...refusedValueProblems(source));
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
