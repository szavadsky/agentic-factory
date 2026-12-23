/** ESTree access shared by the source lints: oxc-parser nodes, no compiler API. */

import { parseSync, visitorKeys } from "oxc-parser";
import type { Node, Program } from "oxc-parser";

export interface ParsedSource {
  source: string;
  program: Program;
  /** Every node in the tree, parents before children. */
  nodes: Node[];
  parent: Map<Node, Node>;
}

function isAstNode(value: unknown): value is Node {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { type?: unknown; start?: unknown };
  return (
    typeof candidate.type === "string" && typeof candidate.start === "number"
  );
}

/** One node's child nodes, by the parser's own visitor keys. */
export function childNodes(node: Node): Node[] {
  const keys = visitorKeys[node.type] ?? [];
  const out: Node[] = [];
  const bag = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const value = bag[key];
    if (Array.isArray(value)) {
      for (const item of value) if (isAstNode(item)) out.push(item);
    } else if (isAstNode(value)) {
      out.push(value);
    }
  }
  return out;
}

/** Parses one TypeScript file and indexes its nodes and parent links. */
export function parseSource(file: string, source: string): ParsedSource {
  const parsed: ParsedSource = {
    source,
    program: parseSync(file, source).program,
    nodes: [],
    parent: new Map(),
  };
  const stack: Node[] = [parsed.program];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    parsed.nodes.push(node);
    for (const child of childNodes(node)) {
      parsed.parent.set(child, node);
      stack.push(child);
    }
  }
  parsed.nodes.sort((a, b) => a.start - b.start);
  return parsed;
}

/** The source text a node spans. */
export function textOf(parsed: ParsedSource, node: Node): string {
  return parsed.source.slice(node.start, node.end);
}

/** The string a literal or substitution-free template spells, else null. */
export function stringValue(node: Node): string | null {
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

/** The property a member expression spells, else null. */
export function propertyName(node: Node): string | null {
  if (node.type !== "MemberExpression") return null;
  if (node.computed) return stringValue(node.property);
  return node.property.type === "Identifier" ? node.property.name : null;
}

/** Expressions that leave the value of their `expression` as it is. */
export const WRAPPERS: ReadonlySet<Node["type"]> = new Set<Node["type"]>([
  "TSNonNullExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "ParenthesizedExpression",
  "ChainExpression",
]);

/** The 1-based line of a source offset. */
export function lineOf(parsed: ParsedSource, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i += 1) {
    if (parsed.source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** A node's ancestors, nearest first. */
export function ancestors(parsed: ParsedSource, node: Node): Node[] {
  const out: Node[] = [];
  let current = parsed.parent.get(node);
  while (current !== undefined) {
    out.push(current);
    current = parsed.parent.get(current);
  }
  return out;
}
