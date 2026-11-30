/**
 * Prompt structure lint: role heading order, one definition per rule, role
 * size ceilings and the architect/subarchitect shared body. It reads the
 * template sources, so it holds without a rendered prompt.
 */

import type { PromptFragment, PromptInventory } from "./prompt-inventory.js";

const TURN_HEADING = "## This turn";
const INCLUDE = /\{%-?\s*include\s+['"]([^'"]+)['"][^%]*%\}/g;
const SINGLE_DEFINITION_WORDS = 8;
/** A repeated rule hides in a clause of two differently worded sentences. */
const CLAUSE_BOUNDARY = /[;:—–()]| - /;

/**
 * Each role's size ceiling in UTF-8 bytes of every fragment it can reach,
 * all branches counted: the debloat rule. A grown prompt fails the lint; lower a ceiling when its
 * prompt shrinks.
 */
export const ROLE_BYTE_BUDGETS: Readonly<Record<string, number>> = {
  adjudicator: 6900,
  architect: 13450,
  "architect-review-return": 5300,
  "browser-qa": 10800,
  codereview: 4300,
  decider: 7600,
  digest: 4900,
  front: 6200,
  "front-type": 4900,
  implementer: 9000,
  infra: 6700,
  intent: 4900,
  "pack-preparer": 5200,
  "plan-checker": 7500,
  pm: 15300,
  qa: 10200,
  "review-architect": 12900,
  reviewer: 11500,
  scout: 4000,
  steward: 4900,
  tester: 4000,
  subarchitect: 12750,
  "subarchitect-host": 2000,
};

/** Sentences and clauses a rule may repeat, by the fragment that holds them. */
const ALLOWED_REPEATS: Readonly<Record<string, readonly string[]>> = {
  "qa-turn": [
    "round 1 carries the cleanliness revision turn's summary/replies and is otherwise empty",
  ],
};

function fragmentsByName(
  inventory: PromptInventory,
): Map<string, PromptFragment> {
  return new Map(inventory.fragments.map((f) => [f.name, f]));
}

/** Templates no other template includes: the roles and step prompts. */
function roots(inventory: PromptInventory): PromptFragment[] {
  const included = new Set(inventory.fragments.flatMap((f) => f.includes));
  return inventory.fragments.filter((f) => !included.has(f.name));
}

/** Every fragment `root` can reach, itself included, whatever branch renders. */
function reachable(
  root: PromptFragment,
  byName: Map<string, PromptFragment>,
): PromptFragment[] {
  const seen = new Map<string, PromptFragment>();
  const stack = [root];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    if (seen.has(next.name)) continue;
    seen.set(next.name, next);
    for (const name of next.includes) {
      const child = byName.get(name);
      if (child !== undefined) stack.push(child);
    }
  }
  return [...seen.values()];
}

/** The template with every literal include replaced by its text, in order. */
function expand(
  fragment: PromptFragment,
  byName: Map<string, PromptFragment>,
  active: readonly string[] = [],
): string {
  const path = [...active, fragment.name];
  return fragment.text.replace(INCLUDE, (whole, name: string) => {
    const child = byName.get(name);
    if (child === undefined || path.includes(name)) return whole;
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

function budgetProblems(
  role: string,
  reach: readonly PromptFragment[],
  budgets: Readonly<Record<string, number>>,
): string[] {
  const budget = budgets[role];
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
  for (const line of promptLines(text)) {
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
    .filter(([, names]) => names.length > 1)
    .filter(
      ([unit, names]) =>
        !names.some((name) => ALLOWED_REPEATS[name]?.includes(unit)),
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
  const architect = byName.get("architect");
  const subarchitect = byName.get("subarchitect");
  if (architect === undefined || subarchitect === undefined) return [];
  const problems: string[] = [];
  for (const shared of ["architect-bounds", "architect-body"]) {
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
      ...budgetProblems(root.name, reachable(root, byName), budgets),
    );
  }
  problems.push(
    ...singleDefinitionProblems(inventory),
    ...architectProblems(byName, inventory),
  );
  return problems.map((problem) => `prompt structure: ${problem}`);
}
