/**
 * Prompt structure lint: role heading order, one definition per rule, role
 * size ceilings, the architect/subarchitect shared body, the domain-neutral
 * base prompt and the self-improve shared fragments. It reads the template
 * sources, so it holds without a rendered prompt.
 */

import fs from "node:fs";
import path from "node:path";

import { domainNeutralProblems } from "./prompt-domain-neutral.js";
import {
  type PromptFragment,
  type PromptInventory,
  reachable,
} from "./prompt-inventory.js";

export const TURN_HEADING = "## This turn";
const INCLUDE = /\{%-?\s*include\s+['"]([^'"]+)['"][^%]*%\}/g;
const SINGLE_DEFINITION_WORDS = 6;
/**
 * Short units two fragments may share, each with why one owner cannot hold
 * it. A paraphrase check was measured and not landed: at 0.60 overlap it
 * flags 77 fragment pairs in the factory prompts, far past a reviewable list.
 */
const ALLOWED_SHORT_REPEATS: Readonly<Record<string, string>> = {
  "approve : the branch is sufficient":
    "the label of each decider verdict fragment; only one renders per turn",
  "iterations/ / in the goal directory":
    "each self-improve review names its own review file's location",
  "no recommendations about what to build":
    "a rule of each self-improve role, which render separately",
};
/** A repeated rule hides in a clause of two differently worded sentences. */
const CLAUSE_BOUNDARY = /[;:—–()]| - /;

/**
 * Each role's size ceiling in UTF-8 bytes of what it can reach: the deduped
 * literal structure plus, per computed include, the largest renderable
 * candidate by transitive reachable size, one variant per computed include
 * since a render picks one value. The debloat rule: a grown prompt fails the
 * lint; lower a ceiling when its prompt shrinks. The ceilings live in
 * `config/prompt-budgets.json` and are read here at runtime relative to the
 * package root.
 */
const ROLE_BYTE_BUDGETS: Readonly<Record<string, number>> = JSON.parse(
  fs.readFileSync(
    path.join(import.meta.dir, "..", "config", "prompt-budgets.json"),
    "utf8",
  ),
) as Record<string, number>;

function fragmentsByName(
  inventory: PromptInventory,
): Map<string, PromptFragment> {
  return new Map(
    [...inventory.fragments, ...(inventory.fields ?? [])].map((fragment) => [
      fragment.name,
      fragment,
    ]),
  );
}

/** Templates no other template includes: the roles and step prompts. */
function roots(inventory: PromptInventory): PromptFragment[] {
  const included = new Set(inventory.fragments.flatMap((f) => f.includes));
  return inventory.fragments.filter((f) => !included.has(f.name));
}

/** The template with every literal include replaced by its text, in order. */
function expand(
  fragment: PromptFragment,
  byName: Map<string, PromptFragment>,
  active: readonly string[] = [],
): string {
  const path = [...active, fragment.name];
  return fragment.text.replace(INCLUDE, (whole, name: string) => {
    const resolved = byName.has(`include/${name}`) ? `include/${name}` : name;
    const child = byName.get(resolved);
    if (child === undefined || path.includes(resolved)) return whole;
    return expand(child, byName, path);
  });
}

function headingsOf(text: string): string[] {
  return text
    .replace(/```[\s\S]*?```/g, "")
    .split("\n")
    .filter((line) => /^#{1,6}\s/.test(line));
}

function headingProblems(role: string, expanded: string): string[] {
  const problems: string[] = [];
  const headings = headingsOf(expanded);
  const h1 = headings.filter((line) => line.startsWith("# "));
  if (h1.length > 1) {
    problems.push(`${role} has ${h1.length} H1 headings: ${h1.join(" | ")}`);
  }
  let previous = 0;
  for (const heading of headings) {
    const level = /^#+/.exec(heading)?.[0].length ?? 0;
    if (previous > 0 && level > previous + 1) {
      problems.push(
        `${role} skips a heading level: H${previous} -> H${level}: ${heading}`,
      );
    }
    previous = level;
  }
  const turnAt = headings.findIndex((line) => line.startsWith(TURN_HEADING));
  if (turnAt >= 0 && turnAt !== headings.length - 1) {
    problems.push(
      `${role} has headings after ${TURN_HEADING}: ${headings.slice(turnAt + 1).join(" | ")}`,
    );
  }
  return problems;
}

/** The first fragment in `root`'s include chain that carries the turn block. */
function turnOwner(
  root: PromptFragment,
  byName: Map<string, PromptFragment>,
  seen = new Set<string>(),
): PromptFragment | undefined {
  if (seen.has(root.name)) return undefined;
  seen.add(root.name);
  if (root.text.split("\n").some((line) => line.startsWith(TURN_HEADING))) {
    return root;
  }
  for (const name of root.includes) {
    const child = byName.get(name);
    const found = child && turnOwner(child, byName, seen);
    if (found) return found;
  }
  return undefined;
}

/** The turn block holds variables only: no prose follows its heading. */
function turnBlockProblems(role: string, owner: PromptFragment): string[] {
  const lines = owner.text.split("\n");
  const at = lines.findIndex((line) => line.startsWith(TURN_HEADING));
  const stray = lines
    .slice(at + 1)
    .filter((line) => line.trim() !== "" && !/^(\s|-|\{%|\{\{)/.test(line));
  return stray.length === 0
    ? []
    : [
        `${role} has prose after ${TURN_HEADING} in ${owner.file}: ${stray.join(" | ")}`,
      ];
}

/** The value a candidate fragment fills into its computed include's name. */
function candidateValue(
  include: PromptFragment["variants"][number]["include"],
  candidate: string,
): string {
  const relative = candidate.startsWith("include/")
    ? candidate.slice("include/".length)
    : candidate;
  return relative.slice(
    include.prefix.length,
    relative.length - include.suffix.length,
  );
}

/**
 * One rendered variant per computed include, not every candidate: a value
 * must resolve every pattern over its variable (an author whose turn partial
 * does not exist renders nothing), and the ceiling takes the largest such
 * candidate by transitive reachable byte size, deduped reachable fragment
 * texts via reachable(). Counting every candidate would add role prompts that
 * merely share a prefix, such as review-architect.
 */
function budgetIncludes(
  fragment: PromptFragment,
  byName: Map<string, PromptFragment>,
): string[] {
  const values = new Set<string>();
  for (const variant of fragment.variants) {
    for (const candidate of variant.candidates) {
      values.add(candidateValue(variant.include, candidate));
    }
  }
  const renderable = new Set(
    [...values].filter((value) =>
      fragment.variants.every((variant) =>
        variant.candidates.some(
          (candidate) => candidateValue(variant.include, candidate) === value,
        ),
      ),
    ),
  );
  const chosen: string[] = [];
  for (const variant of fragment.variants) {
    let largest: PromptFragment | undefined;
    let largestBytes = -1;
    for (const name of variant.candidates) {
      if (!renderable.has(candidateValue(variant.include, name))) continue;
      const candidate = byName.get(name);
      if (candidate === undefined) continue;
      const bytes = reachable(candidate, byName).reduce(
        (sum, f) => sum + Buffer.byteLength(f.text),
        0,
      );
      if (bytes > largestBytes) {
        largest = candidate;
        largestBytes = bytes;
      }
    }
    if (largest !== undefined) chosen.push(largest.name);
  }
  return [...fragment.includes, ...chosen];
}

/** The fragments a role's byte budget counts: structure plus one variant each. */
function budgetReachable(
  root: PromptFragment,
  byName: Map<string, PromptFragment>,
): PromptFragment[] {
  const seen = new Map<string, PromptFragment>();
  const stack = [root];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    if (seen.has(next.name)) continue;
    seen.set(next.name, next);
    for (const name of budgetIncludes(next, byName)) {
      const child = byName.get(name);
      if (child !== undefined) stack.push(child);
    }
  }
  return [...seen.values()];
}

function budgetProblems(
  role: string,
  reach: readonly PromptFragment[],
  budgets: Readonly<Record<string, number>>,
): string[] {
  const name = role.split("/").pop() ?? role;
  const budgetKey = role.startsWith("top/resumed/") ? `${name}/resumed` : name;
  const budget = budgets[budgetKey];
  if (budget === undefined) {
    return [`${role} carries ${TURN_HEADING} but has no byte budget`];
  }
  const bytes = reach.reduce((sum, f) => sum + Buffer.byteLength(f.text), 0);
  return bytes > budget
    ? [`${role} is ${bytes} bytes, over its ${budget}`]
    : [];
}

function promptLines(text: string): string[] {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\{\{[\s\S]*?\}\}/g, " ")
    .replace(/\{%[\s\S]*?%\}/g, " ")
    .split("\n")
    .map((line) =>
      line.replace(/^\s*(#{1,6}\s+|\d+[.)]\s+|[-*]\s+)/, "").trim(),
    )
    .filter(Boolean);
}

function longEnough(part: string): boolean {
  return part.split(/\s+/).length >= SINGLE_DEFINITION_WORDS;
}

function normalizePart(part: string): string {
  return part
    .replace(/[`*["\]]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s.;:,—–-]+|[\s.;:,—–-]+$/g, "")
    .toLowerCase();
}

/** Sentences and the clauses inside them, once per occurrence in the text. */
function promptUnits(text: string): string[] {
  const units: string[] = [];
  // The turn block holds variables only; excluding it keeps the check
  // aligned with the paragraph pass's turn exclusion.
  const beforeTurn = text.split(TURN_HEADING)[0] ?? "";
  for (const line of promptLines(beforeTurn)) {
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      const own = new Set<string>();
      for (const part of [sentence, ...sentence.split(CLAUSE_BOUNDARY)]) {
        const unit = normalizePart(part);
        if (unit && longEnough(unit)) own.add(unit);
      }
      units.push(...own);
    }
  }
  return units;
}

/** A rule must define each unit once: not twice in a fragment, not in two fragments. */
function singleDefinitionProblems(inventory: PromptInventory): string[] {
  const holders = new Map<string, string[]>();
  for (const fragment of inventory.fragments) {
    for (const unit of promptUnits(fragment.text)) {
      holders.set(unit, [...(holders.get(unit) ?? []), fragment.name]);
    }
  }
  return [...holders]
    .filter(
      ([unit, names]) => names.length > 1 && !(unit in ALLOWED_SHORT_REPEATS),
    )
    .map(([unit, names]) => {
      const where =
        new Set(names).size === 1 ? `${names[0]} twice` : names.join(" + ");
      return `${where} repeat one definition (own it in one fragment): ${unit}`;
    });
}

/** Whether `index` in `text` sits inside an `{% if depth ... %}` branch. */
function insideDepthBranch(text: string, index: number): boolean {
  const open: boolean[] = [];
  for (const tag of text.slice(0, index).matchAll(/\{%-?\s*(\w+)([^%]*)%\}/g)) {
    if (tag[1] === "if") open.push(/\bdepth\b/.test(tag[2] ?? ""));
    else if (tag[1] === "endif") open.pop();
  }
  return open.some(Boolean);
}

/** The architect and subarchitect share one body; the register is depth-gated. */
function architectProblems(
  byName: Map<string, PromptFragment>,
  inventory: PromptInventory,
): string[] {
  const architect = byName.get("top/initial/architect");
  const subarchitect = byName.get("top/initial/subarchitect");
  if (architect === undefined || subarchitect === undefined) return [];
  const problems: string[] = [];
  for (const shared of [
    "include/architect/bounds",
    "include/author/architect/body",
  ]) {
    for (const role of [architect, subarchitect]) {
      const names = reachable(role, byName).map((f) => f.name);
      if (!names.includes(shared)) {
        problems.push(`${role.name} does not include the shared ${shared}`);
      }
    }
  }
  for (const fragment of inventory.fragments) {
    const at = fragment.text.indexOf("Architect register");
    if (at >= 0 && !insideDepthBranch(fragment.text, at)) {
      problems.push(
        `${fragment.file} renders the architect register outside a depth branch`,
      );
    }
  }
  return problems;
}

/** The `## Rules` section of a self-improve role, without its heading. */
function rulesSection(text: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith("## Rules"));
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  return rest.slice(0, end < 0 ? undefined : end).join("\n");
}

const SELF_IMPROVE_ROLES = [
  "top/initial/assess-run",
  "top/initial/codebase-review",
  "top/initial/status-review",
];
const SELF_IMPROVE_REVIEWS = [
  "top/initial/codebase-review",
  "top/initial/status-review",
];
const GOAL_DIRECTORY_SENTENCE =
  "The goal directory is the directory holding the intent";
const REVIEW_OUTPUT_LINES = [
  "With no findings, `## Findings` holds `none`",
  "Append to `{{pack_path}}` a `##",
  "The architect answers every numbered finding",
  "Write the review file and its pointer before you write the outcome",
];
const CUT_RULES_PHRASES = ["no plan edits", "no code change"];
const CUT_PACK_RENDER_CLAUSE =
  "the script renders the pack from it after your turn";

/** A role's goal-directory include and the sentence it replaces. */
function goalDirectoryProblems(
  role: string,
  fragment: PromptFragment,
): string[] {
  const problems: string[] = [];
  if (!fragment.includes.includes("include/rules/goal-directory")) {
    problems.push(
      `${role} does not include the shared include/rules/goal-directory`,
    );
  }
  if (fragment.text.includes(GOAL_DIRECTORY_SENTENCE)) {
    problems.push(
      `${role} repeats the shared goal-directory sentence instead of including include/rules/goal-directory`,
    );
  }
  return problems;
}

/** The cut Rules restatements of one role: phrases its intro already states. */
function cutRulesProblems(role: string, rules: string): string[] {
  const phrases =
    role.split("/").pop() === "assess-run"
      ? CUT_RULES_PHRASES
      : [...CUT_RULES_PHRASES, "no verdict on the plan"];
  return phrases
    .filter((phrase) => rules.includes(phrase))
    .map((phrase) => `${role} Rules restates "${phrase}" already in its intro`);
}

/** A review's review-output include and the four lines it replaces. */
function reviewOutputProblems(
  role: string,
  fragment: PromptFragment,
): string[] {
  const problems: string[] = [];
  if (!fragment.includes.includes("include/review/output")) {
    problems.push(`${role} does not include the shared include/review/output`);
  }
  for (const line of REVIEW_OUTPUT_LINES) {
    if (fragment.text.includes(line)) {
      problems.push(
        `${role} repeats a shared review-output line instead of including include/review/output: ${line}`,
      );
    }
  }
  return problems;
}

/**
 * The self-improve dedup holds through its shared fragments: the three roles
 * include `include/rules/goal-directory` instead of repeating its sentence,
 * both reviews include `include/review/output` instead of repeating its four
 * lines, and the cut Rules restatements and pack-render clause stay cut.
 * Direct includes, not
 * reachable ones: the shared fragments live in the factory prompts dir, which
 * a sibling-only inventory does not carry.
 */
function selfImproveProblems(byName: Map<string, PromptFragment>): string[] {
  const problems: string[] = [];
  for (const role of SELF_IMPROVE_ROLES) {
    const fragment = byName.get(role);
    if (fragment === undefined) continue;
    problems.push(
      ...goalDirectoryProblems(role, fragment),
      ...cutRulesProblems(role, rulesSection(fragment.text)),
    );
  }
  for (const role of SELF_IMPROVE_REVIEWS) {
    const fragment = byName.get(role);
    if (fragment === undefined) continue;
    problems.push(...reviewOutputProblems(role, fragment));
  }
  if (
    byName
      .get("top/initial/assess-run")
      ?.text.includes(CUT_PACK_RENDER_CLAUSE) === true
  ) {
    problems.push("assess-run repeats the cut pack-render clause");
  }
  return problems;
}

/** Every structure problem across the inventory, one line each. */
export function structureProblems(
  inventory: PromptInventory,
  budgets: Readonly<Record<string, number>> = ROLE_BYTE_BUDGETS,
): string[] {
  const byName = fragmentsByName(inventory);
  const problems: string[] = [];
  for (const root of roots(inventory)) {
    const owner = turnOwner(root, byName);
    if (owner === undefined) continue;
    problems.push(
      ...headingProblems(root.name, expand(root, byName)),
      ...turnBlockProblems(root.name, owner),
      ...budgetProblems(root.name, budgetReachable(root, byName), budgets),
    );
  }
  problems.push(
    ...singleDefinitionProblems(inventory),
    ...architectProblems(byName, inventory),
    ...domainNeutralProblems(byName),
    ...selfImproveProblems(byName),
  );
  return problems.map((problem) => `prompt structure: ${problem}`);
}
