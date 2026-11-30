/** Deterministic AST check rejecting agent-bound prompt prose inside `src/`. */

import fs from "node:fs";
import path from "node:path";
import type { Node } from "oxc-parser";
import {
  ancestors,
  childNodes,
  lineOf,
  parseSource,
  propertyName,
  textOf,
  type ParsedSource,
} from "./ast.js";

const ALLOWLIST_REL = "config/prompt-prose-allowlist.json";

const AGENT_PROSE_CUE =
  /\b(you are (the|an|a) |you hold a |your assignment|your verdict|carry it out|restated pm|never edit the plan|never invent intent|this is the last call|this is a standalone task|this is a fresh retry|the pm ladder|the previous launch was interrupted|resolve the conflict in the worktree|do not rebase|do not switch branches|weigh whether it is one plan|consider a saga|a steer arrived while|rewrite the outcome|route this evidence|route each pending|route every parked|route every follow-up|make the gates green)\b/i;

const PROMPT_SINK_PROPS = new Set([
  "prompt",
  "repair",
  "resume_note",
  "saga_reminder",
  "upscope_ask",
]);

/** Function forms a prompt sink cannot reach back through. */
const FUNCTION_FORMS = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "MethodDefinition",
  "PropertyDefinition",
  "Constructor",
]);

function collectTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts"))
      out.push(full);
  }
  return out.sort();
}

function loadAllowlist(root: string): Record<string, string> {
  const file = path.join(root, ALLOWLIST_REL);
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>;
}

function isPropertyAssignment(node: Node): boolean {
  return (
    node.type === "Property" &&
    node.kind === "init" &&
    !node.method &&
    !node.shorthand
  );
}

/** A literal's text; `<expr>` stands in for each template substitution. */
function literalText(node: Node): string | null {
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node.type !== "TemplateLiteral") return null;
  const quasis = node.quasis.map(
    (quasi) => quasi.value.cooked ?? quasi.value.raw,
  );
  if (node.expressions.length === 0) return quasis[0] ?? null;
  return quasis.join(" <expr> ");
}

function isIgnoredCall(parsed: ParsedSource, call: Node): boolean {
  if (call.type !== "CallExpression") return false;
  const callee = textOf(parsed, call.callee);
  return (
    callee.endsWith(".describe") ||
    callee.startsWith("console.") ||
    callee.endsWith("makeCause") ||
    callee.endsWith("addIssue") ||
    callee.endsWith("fail")
  );
}

function isIgnoredSink(parsed: ParsedSource, node: Node): boolean {
  for (const cur of ancestors(parsed, node)) {
    if (cur.type === "ThrowStatement") return true;
    if (
      cur.type === "NewExpression" &&
      textOf(parsed, cur.callee).endsWith("Error")
    ) {
      return true;
    }
    if (isIgnoredCall(parsed, cur)) return true;
  }
  return false;
}

/**
 * A prompt-variable page's `variables` record documents each variable; its
 * meanings are reference prose, not text any turn renders.
 */
function isVariableDoc(parsed: ParsedSource, node: Node): boolean {
  if (!isPropertyAssignment(node)) return false;
  const record = parsed.parent.get(node);
  if (record?.type !== "ObjectExpression") return false;
  const holder = parsed.parent.get(record);
  if (holder?.type !== "Property" || propertyName(holder) !== "variables") {
    return false;
  }
  const page = parsed.parent.get(holder);
  return (
    page?.type === "ObjectExpression" &&
    page.properties.some(
      (prop) => prop.type === "Property" && propertyName(prop) === "file",
    )
  );
}

function isPromptSinkAncestor(parsed: ParsedSource, node: Node): boolean {
  const prop = isPropertyAssignment(node) ? propertyName(node) : undefined;
  if (prop !== undefined && !isVariableDoc(parsed, node)) {
    return (
      PROMPT_SINK_PROPS.has(prop) ||
      (prop === "message" && isHarnessCall(parsed, node))
    );
  }
  if (node.type !== "CallExpression") return false;
  const callee = textOf(parsed, node.callee);
  return callee === "steerSession" || callee.endsWith(".steer");
}

function isAgentPromptSink(parsed: ParsedSource, node: Node): boolean {
  return ancestors(parsed, node).some((cur) =>
    isPromptSinkAncestor(parsed, cur),
  );
}

function isHarnessCall(parsed: ParsedSource, prop: Node): boolean {
  let cur = parsed.parent.get(prop);
  while (cur !== undefined) {
    if (cur.type === "CallExpression") {
      const callee = textOf(parsed, cur.callee);
      return callee === "runHarness" || callee.endsWith(".steer");
    }
    if (cur.type === "BlockStatement" || FUNCTION_FORMS.has(cur.type)) {
      return false;
    }
    cur = parsed.parent.get(cur);
  }
  return false;
}

function countSentences(text: string): number {
  return text
    .split(/[.!?](?:\s|$)/)
    .filter((part) => part.trim().split(/\s+/).length >= 3).length;
}

function looksLikeAgentProse(text: string, inPromptSink: boolean): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (AGENT_PROSE_CUE.test(trimmed)) return true;
  if (!inPromptSink) return false;
  const words = trimmed.split(/\s+/).filter(Boolean).length;
  return countSentences(trimmed) >= 2 || words >= 12;
}

function proseViolations(
  file: string,
): Array<{ line: number; sample: string }> {
  const parsed = parseSource(file, fs.readFileSync(file, "utf8"));
  const hits: Array<{ line: number; sample: string }> = [];
  function visit(node: Node): void {
    const text = literalText(node);
    if (
      text !== null &&
      !isIgnoredSink(parsed, node) &&
      looksLikeAgentProse(text, isAgentPromptSink(parsed, node))
    ) {
      hits.push({
        line: lineOf(parsed, node.start),
        sample: text.trim().slice(0, 80),
      });
      return;
    }
    for (const child of childNodes(node)) visit(child);
  }
  visit(parsed.program);
  return hits;
}

/**
 * Scans `src/` for agent-bound prompt prose literals and cross-checks them
 * against `config/prompt-prose-allowlist.json` (which must stay empty).
 */
export function promptProseProblems(root: string): string[] {
  const allowlist = loadAllowlist(root);
  const seenFiles = new Set<string>();
  const problems: string[] = [];
  for (const file of collectTsFiles(path.join(root, "src"))) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    const hits = proseViolations(file);
    if (hits.length === 0) continue;
    seenFiles.add(rel);
    if (rel in allowlist) continue;
    for (const hit of hits) {
      problems.push(
        `prompt prose lint: ${rel}:${hit.line} embeds prompt prose in TypeScript (${JSON.stringify(hit.sample)})`,
      );
    }
  }
  for (const entry of Object.keys(allowlist).sort()) {
    if (!seenFiles.has(entry)) {
      problems.push(
        `prompt prose lint: stale allowlist entry "${entry}" in ${ALLOWLIST_REL}`,
      );
    }
  }
  return problems;
}
