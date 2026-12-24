/** Invocation-narrowing violations: reported, never a rejection. */

import { parse } from "yaml";
import { isJsonObject, propertiesOf } from "../json-schema.js";
import { migrateStallRoutes } from "../types/outcome.js";
import type { NarrowingSchemas } from "./types.js";

type RawNode = Record<string, unknown>;
type Path = readonly (string | number)[];

function pathText(path: Path): string {
  let text = "$";
  for (const part of path) {
    text += typeof part === "number" ? `[${part}]` : `.${part}`;
  }
  return text;
}

function enumFindings(
  base: RawNode,
  narrowed: RawNode,
  value: unknown,
  path: Path,
  out: string[],
): void {
  if (!Array.isArray(base.enum)) return;
  const offered = Array.isArray(narrowed.enum) ? narrowed.enum : [];
  if (base.enum.includes(value) && !offered.includes(value)) {
    out.push(`${pathText(path)}: unexpected value ${JSON.stringify(value)}`);
  }
}

function requiredFindings(
  base: RawNode,
  narrowed: RawNode,
  value: Record<string, unknown>,
  path: Path,
  out: string[],
): void {
  if (!Array.isArray(narrowed.required)) return;
  const baseRequired = new Set(
    Array.isArray(base.required) ? base.required : [],
  );
  for (const key of narrowed.required) {
    if (typeof key !== "string" || baseRequired.has(key)) continue;
    if (!Object.hasOwn(value, key)) {
      out.push(`${pathText([...path, key])}: missing required field`);
    }
  }
}

function walkOutcome(
  base: RawNode,
  narrowed: RawNode,
  value: unknown,
  path: Path,
  out: string[],
): void {
  enumFindings(base, narrowed, value, path, out);
  if (Array.isArray(value)) {
    const baseItems = isJsonObject(base.items) ? base.items : undefined;
    const narrowedItems = isJsonObject(narrowed.items)
      ? narrowed.items
      : undefined;
    if (baseItems && narrowedItems) {
      value.forEach((item, index) => {
        walkOutcome(baseItems, narrowedItems, item, [...path, index], out);
      });
    }
    return;
  }
  if (!isJsonObject(value)) return;
  requiredFindings(base, narrowed, value, path, out);
  const baseProps = propertiesOf(base);
  const narrowedProps = propertiesOf(narrowed);
  for (const [key, child] of Object.entries(value)) {
    const baseChild = baseProps?.[key];
    const narrowedChild = narrowedProps?.[key];
    if (narrowedChild === undefined) {
      if (baseChild !== undefined) {
        out.push(`${pathText([...path, key])}: unexpected field`);
      }
    } else if (isJsonObject(baseChild) && isJsonObject(narrowedChild)) {
      walkOutcome(baseChild, narrowedChild, child, [...path, key], out);
    }
  }
}

/**
 * What the narrowed schema refuses in a delivered outcome text that the
 * unnarrowed one accepts, walking the outcome beside both schemas.
 */
export function narrowingAdvisories(
  text: string,
  schemas: NarrowingSchemas,
): string[] {
  const value = migrateStallRoutes(parse(text));
  const findings: string[] = [];
  walkOutcome(
    schemas.base as RawNode,
    schemas.narrowed as RawNode,
    value,
    [],
    findings,
  );
  return findings.map((finding) => `invocation schema: ${finding}`);
}
