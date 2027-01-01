/**
 * Task-leg routing ownership lint: only `src/kernel/output-kind.ts` may read
 * an outcome's decision fields (`verdict`, `ending`, `status`, `qa`,
 * `findings`, `replies`) to choose a next step. Reducer, settlement, acceptance
 * and metrics ask an OutputKind object or one of its helpers instead.
 */

import fs from "node:fs";
import path from "node:path";
import type { Node } from "oxc-parser";
import { walkFiles } from "../src/core/files.js";
import { hostOs } from "../src/core/os/index.js";
import { lineOf, parseSource, stringValue, textOf } from "./ast.js";

const DECISION_FIELDS = new Set([
  "verdict",
  "ending",
  "status",
  "qa",
  "findings",
  "replies",
]);

const EXACT_FILES = new Set([
  "src/kernel/verdict-edit.ts",
  "src/kernel/gate-adjudication-settle.ts",
  "src/kernel/review-pushback.ts",
  "src/kernel/review-items.ts",
  "src/kernel/review.ts",
  "src/kernel/qa.ts",
  "src/kernel/progress.ts",
  "src/kernel/since.ts",
  "src/kernel/waste.ts",
  "src/kernel/waste-rebutted.ts",
  "src/kernel/launch-kind.ts",
  "src/kernel/record.ts",
  "src/kernel/context-pack/escalation.ts",
  "src/cli/commands/validate.ts",
]);

const TASK_LEG_FAMILIES = [
  /^src\/kernel\/derive-task\.ts$/,
  /^src\/kernel\/derive-task-[^/]+\.ts$/,
  /^src\/kernel\/derive\/[^/]+\.ts$/,
  /^src\/kernel\/flow-[^/]+\.ts$/,
  /^src\/kernel\/integrate\/[^/]+\.ts$/,
  /^src\/kernel\/acceptance\/[^/]+\.ts$/,
  /^src\/kernel\/agent\/[^/]+\.ts$/,
  /^src\/kernel\/metrics\/[^/]+\.ts$/,
  /^src\/kernel\/steward\/[^/]+\.ts$/,
];

function isTaskLegFile(rel: string): boolean {
  return (
    EXACT_FILES.has(rel) ||
    TASK_LEG_FAMILIES.some((pattern) => pattern.test(rel))
  );
}

function unwrap(node: Node | null | undefined): Node | null {
  let current = node;
  if (current == null) return null;
  while (
    current.type === "ChainExpression" ||
    current.type === "TSNonNullExpression" ||
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "ParenthesizedExpression"
  ) {
    current = (current as { expression: Node }).expression;
  }
  return current;
}

function memberName(node: Node | null | undefined): string | undefined {
  const member = unwrap(node);
  if (member === null || member.type !== "MemberExpression") return undefined;
  const property = member.property;
  if (member.computed) return stringValue(property) ?? undefined;
  return property.type === "Identifier" ? property.name : undefined;
}

function isOutcomeExpression(
  node: Node | null | undefined,
  names: ReadonlySet<string>,
): boolean {
  const current = unwrap(node);
  if (current === null) return false;
  if (current.type === "LogicalExpression" && current.operator === "??") {
    return (
      isOutcomeExpression(current.left as Node, names) ||
      isOutcomeExpression(current.right as Node, names)
    );
  }
  if (current.type === "Identifier") return names.has(current.name);
  return memberName(current) === "outcome";
}

function boundName(node: Node | null | undefined): string | undefined {
  const current = unwrap(node);
  if (current === null) return undefined;
  if (current.type === "Identifier") return current.name;
  if (current.type === "AssignmentPattern") {
    return boundName(current.left as Node);
  }
  return undefined;
}

function addAlias(
  names: Set<string>,
  binding: Node | null | undefined,
  value: Node | null | undefined,
): boolean {
  if (!isOutcomeExpression(value, names)) return false;
  const name = boundName(binding);
  if (name === undefined || names.has(name)) return false;
  names.add(name);
  return true;
}

function propertyAlias(
  node: Node,
  parent: Node | undefined,
  names: Set<string>,
): boolean {
  if (node.type !== "Property" || parent?.type !== "ObjectPattern") {
    return false;
  }
  const key = node.key;
  const keyName = key.type === "Identifier" ? key.name : stringValue(key);
  if (keyName !== "outcome") return false;
  const name = boundName(node.value);
  if (name === undefined || names.has(name)) return false;
  names.add(name);
  return true;
}

function propagateAlias(
  node: Node,
  parent: Node | undefined,
  names: Set<string>,
): boolean {
  if (node.type === "VariableDeclarator") {
    return addAlias(names, node.id as Node, node.init);
  }
  if (node.type === "AssignmentExpression" && node.operator === "=") {
    return addAlias(names, node.left, node.right);
  }
  if (node.type === "AssignmentPattern") {
    return addAlias(names, node.left, node.right);
  }
  return propertyAlias(node, parent, names);
}

function outcomeAliases(parsed: ReturnType<typeof parseSource>): Set<string> {
  const names = new Set(["outcome"]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of parsed.nodes) {
      if (propagateAlias(node, parsed.parent.get(node), names)) {
        changed = true;
      }
    }
  }
  return names;
}

function decisionFieldRead(
  node: Node,
  names: ReadonlySet<string>,
): string | undefined {
  if (node.type !== "MemberExpression") return undefined;
  const field = memberName(node);
  if (field === undefined || !DECISION_FIELDS.has(field)) return undefined;
  if (!isOutcomeExpression(node.object, names)) return undefined;
  return field;
}

function destructuredFields(pattern: Node): string[] {
  const current = pattern;
  if (current.type !== "ObjectPattern") return [];
  const fields: string[] = [];
  for (const property of current.properties) {
    if (property.type !== "Property") continue;
    const key = property.key;
    const name =
      key.type === "Identifier" ? key.name : (stringValue(key) ?? undefined);
    if (name !== undefined && DECISION_FIELDS.has(name)) fields.push(name);
  }
  return fields;
}

function typedOutcomeFields(
  parsed: ReturnType<typeof parseSource>,
  node: Node,
): string[] {
  if (node.type !== "ObjectPattern") return [];
  const annotation = (node as { typeAnnotation?: Node | null }).typeAnnotation;
  if (annotation == null) return [];
  if (!/\b\w*Outcome\b/.test(textOf(parsed, annotation))) return [];
  return destructuredFields(node);
}

interface RawHit {
  field: string;
  line: number;
  action: "read" | "destructured";
}

function patternHits(
  parsed: ReturnType<typeof parseSource>,
  node: Node,
): RawHit[] {
  const hits: RawHit[] = [];
  if (
    node.type === "Property" &&
    parsed.parent.get(node)?.type === "ObjectPattern"
  ) {
    const key = node.key;
    const keyName = key.type === "Identifier" ? key.name : stringValue(key);
    const value = unwrap(node.value);
    if (keyName === "outcome" && value?.type === "ObjectPattern") {
      hits.push(
        ...destructuredFields(value).map((field) => ({
          field,
          line: lineOf(parsed, value.start),
          action: "destructured" as const,
        })),
      );
    }
  }
  if (node.type === "ObjectPattern") {
    hits.push(
      ...typedOutcomeFields(parsed, node).map((field) => ({
        field,
        line: lineOf(parsed, node.start),
        action: "destructured" as const,
      })),
    );
  }
  return hits;
}

function destructuredHits(
  parsed: ReturnType<typeof parseSource>,
  start: number,
  fields: string[],
): RawHit[] {
  return fields.map((field) => ({
    field,
    line: lineOf(parsed, start),
    action: "destructured" as const,
  }));
}

function nodeRawHits(
  parsed: ReturnType<typeof parseSource>,
  node: Node,
  names: ReadonlySet<string>,
): RawHit[] {
  const field = decisionFieldRead(node, names);
  if (field !== undefined) {
    return [{ field, line: lineOf(parsed, node.start), action: "read" }];
  }
  if (
    node.type === "VariableDeclarator" &&
    isOutcomeExpression(node.init, names)
  ) {
    return destructuredHits(
      parsed,
      node.start,
      destructuredFields(node.id as Node),
    );
  }
  if (
    node.type === "AssignmentExpression" &&
    isOutcomeExpression(node.right, names)
  ) {
    return destructuredHits(parsed, node.start, destructuredFields(node.left));
  }
  return patternHits(parsed, node);
}

function rawReads(parsed: ReturnType<typeof parseSource>): string[] {
  const names = outcomeAliases(parsed);
  const found: string[] = [];
  const seen = new Set<string>();
  for (const node of parsed.nodes) {
    for (const hit of nodeRawHits(parsed, node, names)) {
      const message = `raw outcome.${hit.field} ${hit.action} at line ${hit.line}; use an OutputKind`;
      if (seen.has(message)) continue;
      seen.add(message);
      found.push(message);
    }
  }
  return found;
}

/** Every raw task-leg decision-field read `root` carries, empty when clean. */
export function outputKindOwnershipProblems(root: string): string[] {
  const resolvedRoot = path.resolve(root);
  const sourceDir = path.join(resolvedRoot, "src");
  if (!fs.existsSync(sourceDir)) return [];
  const files = walkFiles(sourceDir, (file) => file.endsWith(".ts")).sort();
  const problems: string[] = [];
  for (const file of files) {
    const rel = hostOs().repoPath(path.relative(resolvedRoot, file));
    if (!isTaskLegFile(rel)) continue;
    const source = fs.readFileSync(file, "utf8");
    const parsed = parseSource(file, source);
    for (const read of rawReads(parsed)) {
      problems.push(`output-kind ownership: ${rel}: ${read}`);
    }
  }
  return problems;
}

if (import.meta.main) {
  const problems = outputKindOwnershipProblems(process.argv[2] ?? ".");
  for (const problem of problems) console.log(problem);
  process.exit(problems.length > 0 ? 1 : 0);
}
