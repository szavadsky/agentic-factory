/**
 * Which values of one source lead to `FACTORY_TREE_ROOT`: what each name and
 * object property may hold, and so what an expression may hold.
 */

import type { Node } from "oxc-parser";
import { propertyName, stringValue, WRAPPERS } from "./ast.js";

export const TREE_ROOT = "FACTORY_TREE_ROOT";

/**
 * What a value may hold on the way to the tree root, one bit each: the global
 * object, `process`, another object with an `env` (`Bun`, `import.meta`), an
 * environment, the root itself, and above those one object literal or function
 * of the source. One name may be bound to several.
 */
type Held = bigint;
const NOTHING = 0n;
const GLOBAL = 1n;
export const PROCESS = 2n;
const RUNTIME = 4n;
export const ENV = 8n;
export const ROOT = 16n;

/** What one source's names and properties may hold; flat across scopes. */
export interface Aliases {
  /** By name, the globals included. */
  names: Map<string, Held>;
  /** The bit of each object literal and function met so far. */
  sites: Map<Node, Held>;
  /** By property key, then by the bit of the object holding the property. */
  fields: Map<string, Map<Held, Held>>;
}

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
  return { names: new Map(GLOBALS), sites: new Map(), fields: new Map() };
}

/** Adds `value` to what `map` holds at `key`, and reports whether that is new. */
function merge<K>(map: Map<K, Held>, key: K, value: Held): boolean {
  const before = map.get(key) ?? NOTHING;
  const after = before | value;
  if (after === before) return false;
  map.set(key, after);
  return true;
}

/** Records that `name` may hold `value`, and reports whether that is new. */
export function addAlias(aliases: Aliases, name: string, value: Held): boolean {
  return merge(aliases.names, name, value);
}

/** The bit standing for the object or function that `node` creates. */
function site(aliases: Aliases, node: Node): Held {
  let bit = aliases.sites.get(node);
  if (bit === undefined) {
    bit = ROOT << BigInt(aliases.sites.size + 1);
    aliases.sites.set(node, bit);
  }
  return bit;
}

/** Records that `key` of whatever object `owner` may be holds `value`. */
function addField(
  aliases: Aliases,
  owner: Held,
  key: string | null,
  value: Held,
): boolean {
  if (key === null || value === NOTHING) return false;
  let byOwner = aliases.fields.get(key);
  if (byOwner === undefined) {
    byOwner = new Map();
    aliases.fields.set(key, byOwner);
  }
  let grew = false;
  for (const bit of aliases.sites.values()) {
    if (owner & bit && merge(byOwner, bit, value)) grew = true;
  }
  return grew;
}

/** What `key` of the environment or a runtime object holding `owner` holds. */
function builtinMember(owner: Held, key: string): Held {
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

/** What `key` of a value holding `owner` holds. */
function heldMember(aliases: Aliases, owner: Held, key: string | null): Held {
  if (key === null || owner === NOTHING) return NOTHING;
  let member = builtinMember(owner, key);
  for (const [bit, value] of aliases.fields.get(key) ?? []) {
    if (owner & bit) member |= value;
  }
  return member;
}

/** The name an object literal's or pattern's property spells, else null. */
function keyName(property: Extract<Node, { type: "Property" }>): string | null {
  const { key } = property;
  return key.type === "Identifier" && !property.computed
    ? key.name
    : stringValue(key);
}

/** What an expression may hold, however it is spelled. */
export function held(aliases: Aliases, node: Node): Held {
  if (WRAPPERS.has(node.type)) {
    return held(aliases, (node as Node & { expression: Node }).expression);
  }
  switch (node.type) {
    case "Identifier":
      return aliases.names.get(node.name) ?? NOTHING;
    case "MetaProperty":
      return RUNTIME;
    case "MemberExpression":
      return heldMember(
        aliases,
        held(aliases, node.object),
        propertyName(node),
      );
    case "AssignmentExpression":
      return ALIASING.has(node.operator) ? held(aliases, node.right) : NOTHING;
    case "LogicalExpression":
      return node.operator === "&&"
        ? held(aliases, node.right)
        : held(aliases, node.left) | held(aliases, node.right);
    case "ConditionalExpression":
      return held(aliases, node.consequent) | held(aliases, node.alternate);
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return site(aliases, node);
    case "ObjectExpression":
      // A spread copies properties, so the object may be read as its source.
      return node.properties.reduce(
        (value, property) =>
          property.type === "SpreadElement"
            ? value | held(aliases, property.argument)
            : value,
        site(aliases, node),
      );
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

/** Each name or property `pattern` writes out of a value holding `value`. */
export function* bound(
  aliases: Aliases,
  pattern: Node,
  value: Held,
): Generator<
  [Extract<Node, { type: "Identifier" | "MemberExpression" }>, Held]
> {
  if (value === NOTHING) return;
  switch (pattern.type) {
    case "Identifier":
    case "MemberExpression":
      yield [pattern, value];
      break;
    case "AssignmentPattern":
      yield* bound(aliases, pattern.left, value);
      break;
    case "ObjectPattern":
      for (const property of pattern.properties) {
        if (property.type === "RestElement") {
          yield* bound(aliases, property.argument, value);
        } else {
          const member = heldMember(aliases, value, keyName(property));
          yield* bound(aliases, property.value, member);
        }
      }
  }
}

/**
 * Records what `pattern` takes out of `value`. A root itself is not an alias:
 * the scan follows it from where it is taken.
 */
function bindPattern(aliases: Aliases, pattern: Node, value: Held): boolean {
  let grew = false;
  for (const [target, holds] of bound(aliases, pattern, value)) {
    const added =
      target.type === "Identifier"
        ? addAlias(aliases, target.name, holds & ~ROOT)
        : addField(
            aliases,
            held(aliases, target.object),
            propertyName(target),
            holds & ~ROOT,
          );
    if (added) grew = true;
  }
  return grew;
}

/** Binds the parameters of every function `call` may invoke to its arguments. */
function bindArguments(
  aliases: Aliases,
  call: Extract<Node, { type: "CallExpression" }>,
): boolean {
  const callee = held(aliases, call.callee);
  if (callee === NOTHING) return false;
  let grew = false;
  for (const [node, bit] of aliases.sites) {
    if (!(callee & bit) || !("params" in node)) continue;
    for (const [index, argument] of call.arguments.entries()) {
      const param = node.params[index] as Node | undefined;
      if (param === undefined) break;
      if (bindPattern(aliases, param, held(aliases, argument))) grew = true;
    }
  }
  return grew;
}

/** Records what `node` itself puts into a name or a property. */
function bindNode(aliases: Aliases, node: Node): boolean {
  switch (node.type) {
    case "FunctionDeclaration":
      return node.id === null
        ? false
        : addAlias(aliases, node.id.name, site(aliases, node));
    case "CallExpression":
      return bindArguments(aliases, node);
    case "ObjectExpression": {
      let grew = false;
      for (const property of node.properties) {
        if (property.type !== "Property") continue;
        const value = held(aliases, property.value) & ~ROOT;
        const owner = site(aliases, node);
        if (addField(aliases, owner, keyName(property), value)) grew = true;
      }
      return grew;
    }
    default: {
      const found = binding(node);
      return (
        found !== null &&
        bindPattern(aliases, found.pattern, held(aliases, found.from))
      );
    }
  }
}

/** Records what every name and property `nodes` bind may hold. */
export function bindAliases(aliases: Aliases, nodes: readonly Node[]): void {
  // To a fixed point: a function may read a name bound below it, and an
  // assignment may sit above the one binding its source.
  for (let grew = true; grew; ) {
    grew = false;
    for (const node of nodes) {
      if (bindNode(aliases, node)) grew = true;
    }
  }
}
