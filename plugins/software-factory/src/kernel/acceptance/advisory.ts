/** Invocation-narrowing violations: reported, never a rejection. */

import { parse } from "yaml";
import type { z } from "zod";
import { offeredOutcomeSchema } from "../invocation-schema.js";
import type { InvocationSchemaContract } from "../invocation-schema-types.js";
import { migrateStallRoutes } from "../types/outcome.js";

function pathText(path: readonly PropertyKey[]): string {
  let text = "$";
  for (const part of path) {
    text += typeof part === "number" ? `[${part}]` : `.${String(part)}`;
  }
  return text;
}

interface Refusal {
  path: readonly PropertyKey[];
  message: string;
}

/** What `schema` refuses in `value`, keyed by path and refusal alike. */
function refusals(schema: z.ZodType, value: unknown): Map<string, Refusal> {
  const refused = new Map<string, Refusal>();
  const add = (path: readonly PropertyKey[], message: string): void => {
    refused.set(`${pathText(path)}\0${message}`, { path, message });
  };
  const parsed = schema.safeParse(value, { reportInput: true });
  for (const issue of parsed.error?.issues ?? []) {
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        add([...issue.path, key], "unexpected field");
      }
    } else {
      add(
        issue.path,
        issue.input === undefined
          ? "missing required field"
          : `unexpected value ${JSON.stringify(issue.input)}`,
      );
    }
  }
  return refused;
}

/** Position of `segment` in its delivered parent; an absent segment ranks first. */
function segmentRank(parent: unknown, segment: PropertyKey): number {
  if (Array.isArray(parent)) {
    return typeof segment === "number" ? segment : -1;
  }
  if (typeof parent === "object" && parent !== null) {
    return Object.keys(parent).indexOf(String(segment));
  }
  return -1;
}

function childOf(parent: unknown, segment: PropertyKey): unknown {
  if (typeof parent !== "object" || parent === null) return undefined;
  return (parent as Record<PropertyKey, unknown>)[segment];
}

/**
 * Delivered order, depth-first: a node's own note first, then its entries as
 * written; a missing field ranks before the entries its object does carry.
 */
function compareRefusals(
  value: unknown,
  left: Refusal,
  right: Refusal,
): number {
  let node: unknown = value;
  const length = Math.max(left.path.length, right.path.length);
  for (let index = 0; index < length; index += 1) {
    const leftSeg = left.path[index];
    const rightSeg = right.path[index];
    if (leftSeg === undefined) return -1;
    if (rightSeg === undefined) return 1;
    if (leftSeg !== rightSeg) {
      return segmentRank(node, leftSeg) - segmentRank(node, rightSeg);
    }
    node = childOf(node, leftSeg);
  }
  return 0;
}

/**
 * What the turn's offered schema refuses in a delivered outcome text that the
 * unnarrowed one accepts.
 */
export function narrowingAdvisories(
  text: string,
  contract: InvocationSchemaContract,
): string[] {
  const value = migrateStallRoutes(parse(text));
  const { outcomeSchema } = contract;
  const unnarrowed = refusals(
    offeredOutcomeSchema(outcomeSchema, undefined, true),
    value,
  );
  const offered = refusals(
    offeredOutcomeSchema(outcomeSchema, contract, true),
    value,
  );
  return [...offered.entries()]
    .filter(([key]) => !unnarrowed.has(key))
    .map(([, refusal]) => refusal)
    .sort((left, right) => compareRefusals(value, left, right))
    .map(
      ({ path, message }) => `invocation schema: ${pathText(path)}: ${message}`,
    );
}
