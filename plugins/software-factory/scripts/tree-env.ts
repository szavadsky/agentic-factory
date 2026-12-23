/**
 * Which values of one source lead to `FACTORY_TREE_ROOT`: what each name may
 * hold, and so what an expression may hold.
 */

import type { Node } from "oxc-parser";
import { propertyName, stringValue, WRAPPERS } from "./ast.js";

export const TREE_ROOT = "FACTORY_TREE_ROOT";

/**
 * What a value may hold on the way to the tree root, as flags: the global
 * object, `process`, another object with an `env` (`Bun`, `import.meta`), an
 * environment, or the root itself. One name may be bound to several.
 */
type Held = number;
const NOTHING = 0;
const GLOBAL = 1;
export const PROCESS = 2;
const RUNTIME = 4;
export const ENV = 8;
export const ROOT = 16;

/** What each name may hold, the globals included; flat across scopes. */
export type Aliases = Map<string, Held>;

/** Names that lead to the environment without being declared. */
const GLOBALS: readonly (readonly [string, Held])[] = [
  ["globalThis", GLOBAL],
  ["global", GLOBAL],
  ["process", PROCESS],
  ["Bun", RUNTIME],
];

/** Assignment operators that may leave the right side's value in the left. */
const ALIASING = new Set(["=", "||=", "&&=", "??="]);

export function globalAliases(): Aliases {
  return new Map(GLOBALS);
}

/** Records that `name` may hold `value`, and reports whether that is new. */
export function addAlias(aliases: Aliases, name: string, value: Held): boolean {
  const before = aliases.get(name) ?? NOTHING;
  const after = before | value;
  if (after === before) return false;
  aliases.set(name, after);
  return true;
}

/** What `key` of an object holding `owner` holds: the keys never overlap. */
function heldMember(owner: Held, key: string | null): Held {
  switch (key) {
    case "process":
      return owner & GLOBAL ? PROCESS : NOTHING;
    case "Bun":
      return owner & GLOBAL ? RUNTIME : NOTHING;
    case "env":
      return owner & (PROCESS | RUNTIME) ? ENV : NOTHING;
    case TREE_ROOT:
      return owner & ENV ? ROOT : NOTHING;
    default:
      return NOTHING;
  }
}

/** What an expression may hold, however it is spelled. */
export function held(aliases: Aliases, node: Node): Held {
  if (WRAPPERS.has(node.type)) {
    return held(aliases, (node as Node & { expression: Node }).expression);
  }
  switch (node.type) {
    case "Identifier":
      return aliases.get(node.name) ?? NOTHING;
    case "MetaProperty":
      return RUNTIME;
    case "MemberExpression":
      return heldMember(held(aliases, node.object), propertyName(node));
    case "AssignmentExpression":
      return ALIASING.has(node.operator) ? held(aliases, node.right) : NOTHING;
    default:
      return NOTHING;
  }
}

/**
 * The pattern `node` binds and the expression it binds it out of: a
 * declaration, an assignment, or a default.
 */
export function binding(node: Node): { pattern: Node; from: Node } | null {
  switch (node.type) {
    case "VariableDeclarator":
      return node.init === null ? null : { pattern: node.id, from: node.init };
    case "AssignmentExpression":
      return ALIASING.has(node.operator)
        ? { pattern: node.left, from: node.right }
        : null;
    case "AssignmentPattern":
      return { pattern: node.left, from: node.right };
    default:
      return null;
  }
}

/** Each name `pattern` binds out of a value holding `value`, with its holding. */
export function* bound(
  pattern: Node,
  value: Held,
): Generator<[Extract<Node, { type: "Identifier" }>, Held]> {
  if (value === NOTHING) return;
  if (pattern.type === "Identifier") {
    yield [pattern, value];
  } else if (pattern.type === "AssignmentPattern") {
    yield* bound(pattern.left, value);
  } else if (pattern.type === "ObjectPattern") {
    for (const property of pattern.properties) {
      if (property.type !== "Property") continue;
      const { key } = property;
      const name =
        key.type === "Identifier" && !property.computed
          ? key.name
          : stringValue(key);
      yield* bound(property.value, heldMember(value, name));
    }
  }
}

/**
 * Records every name `nodes` bind to something on the way to the root. A root
 * itself is not an alias: the scan follows it from where it is taken.
 */
export function bindAliases(aliases: Aliases, nodes: readonly Node[]): void {
  // To a fixed point: a function may read a name bound below it, and an
  // assignment may sit above the one binding its source.
  for (let grew = true; grew; ) {
    grew = false;
    for (const node of nodes) {
      const found = binding(node);
      if (found === null) continue;
      const value = held(aliases, found.from);
      for (const [id, holds] of bound(found.pattern, value)) {
        if (addAlias(aliases, id.name, holds & ~ROOT)) grew = true;
      }
    }
  }
}
