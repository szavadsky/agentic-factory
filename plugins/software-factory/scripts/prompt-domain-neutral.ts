/**
 * Domain-neutral prompt check: renders the architect family with empty
 * `project_type` and scans both non-software fragments and the rendered output
 * for software terms.
 */

import path from "node:path";
import { type FS, Liquid } from "liquidjs";
import { registerAddendumTag } from "../src/kernel/prompts.js";
import { type PromptFragment, reachable } from "./prompt-inventory.js";

/**
 * Software terms that may only appear in the `include/project-type/software`
 * fragment: a render with empty `project_type` is domain-neutral, so the
 * architect family's fragments outside it and its empty-`project_type`
 * renders carry none of them.
 */
const SOFTWARE_TERMS = [
  "clean-code",
  "clean code",
  "test runtime",
  "test time",
  "compact",
  "reuse opportunities",
  "stack",
  "CI/CD",
  "scope of checks",
] as const;
const ARCHITECT_FAMILY = [
  "top/initial/architect",
  "top/initial/subarchitect",
  "top/initial/review-architect",
] as const;
const SOFTWARE_FRAGMENT = "include/project-type/software";

function inventoryLiquid(byName: Map<string, PromptFragment>): Liquid {
  const resolve = (dir: string, file: string, ext: string): string =>
    path.posix.resolve(dir, path.posix.extname(file) ? file : file + ext);
  const keyOf = (file: string): string =>
    file.replace(/^\/+/, "").replace(/\.md$/, "");
  const fsAdapter: FS = {
    sep: "/",
    dirname: (file) => path.posix.dirname(file),
    resolve,
    existsSync: (file) => byName.has(keyOf(file)),
    readFileSync: (file) => byName.get(keyOf(file))?.text ?? "",
    exists: async (file) => byName.has(keyOf(file)),
    readFile: async (file) => byName.get(keyOf(file))?.text ?? "",
    containsSync: () => true,
    contains: async () => true,
  };
  const engine = new Liquid({
    root: ["/"],
    extname: ".md",
    strictVariables: false,
    strictFilters: true,
    partials: ["/include"],
    fs: fsAdapter,
  });
  registerAddendumTag(engine);
  return engine;
}

function fragmentSoftwareProblems(
  role: string,
  root: PromptFragment,
  byName: Map<string, PromptFragment>,
  softwareOnly: ReadonlySet<string>,
): { problems: string[]; flaggedTerms: Set<string> } {
  const problems: string[] = [];
  const flaggedTerms = new Set<string>();
  for (const fragment of reachable(root, byName)) {
    if (softwareOnly.has(fragment.name)) continue;
    const text = fragment.text.toLowerCase();
    for (const term of SOFTWARE_TERMS) {
      if (text.includes(term.toLowerCase())) {
        flaggedTerms.add(term);
        problems.push(
          `${role} carries software term "${term}" in ${fragment.file}, outside the software fragment`,
        );
      }
    }
  }
  return { problems, flaggedTerms };
}

function renderSoftwareProblems(
  role: string,
  engine: Liquid,
  flaggedTerms: ReadonlySet<string>,
): string[] {
  let rendered: string;
  try {
    rendered = engine.renderFileSync(role, { project_type: "" });
  } catch (error) {
    const message = (error as Error).message ?? String(error);
    return [`${role} failed to render with empty project_type: ${message}`];
  }
  const text = rendered.toLowerCase();
  const problems: string[] = [];
  for (const term of SOFTWARE_TERMS) {
    if (flaggedTerms.has(term)) continue;
    if (text.includes(term.toLowerCase())) {
      problems.push(
        `${role} renders software term "${term}" with empty project_type`,
      );
    }
  }
  return problems;
}

/** Software-term problems across architect fragments and empty-`project_type` renders. */
export function domainNeutralProblems(
  byName: Map<string, PromptFragment>,
): string[] {
  const software = byName.get(SOFTWARE_FRAGMENT);
  const softwareOnly = new Set(
    software === undefined
      ? []
      : reachable(software, byName).map((f) => f.name),
  );
  const roles = ARCHITECT_FAMILY.filter((role) => byName.has(role));
  const targets =
    roles.length > 0
      ? roles
      : byName.has("include/author/architect/body")
        ? ["include/author/architect/body"]
        : [];
  if (targets.length === 0) return [];
  const engine = inventoryLiquid(byName);
  const problems: string[] = [];
  for (const role of targets) {
    const root = byName.get(role);
    if (root === undefined) continue;
    const { problems: fragmentProblems, flaggedTerms } =
      fragmentSoftwareProblems(role, root, byName, softwareOnly);
    problems.push(
      ...fragmentProblems,
      ...renderSoftwareProblems(role, engine, flaggedTerms),
    );
  }
  return problems;
}
