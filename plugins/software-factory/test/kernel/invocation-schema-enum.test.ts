import { describe, expect, it } from "bun:test";
import { validateAgainstFlatSchema } from "../../src/kernel/invocation-schema.js";
import type { JsonNode } from "../../src/kernel/json-schema-types.js";

type Raw = Record<string, unknown>;

const findings = (value: unknown, schema: Raw): string[] =>
  validateAgainstFlatSchema(value, schema as unknown as JsonNode);

/** Every position a scalar node can sit in, with the field its refusal names. */
const positions: {
  name: string;
  at: (node: Raw) => Raw;
  wrap: (value: unknown) => unknown;
  field: string;
}[] = [
  { name: "top level", at: (node) => node, wrap: (value) => value, field: "$" },
  {
    name: "properties",
    at: (node) => ({ type: "object", properties: { field: node } }),
    wrap: (value) => ({ field: value }),
    field: "$.field",
  },
  {
    name: "items",
    at: (node) => ({ type: "array", items: node }),
    wrap: (value) => [value],
    field: "$[0]",
  },
  {
    name: "allOf",
    at: (node) => ({ allOf: [node] }),
    wrap: (value) => value,
    field: "$",
  },
  {
    name: "anyOf",
    at: (node) => ({ anyOf: [node, { type: "boolean" }] }),
    wrap: (value) => value,
    field: "$",
  },
  {
    name: "oneOf",
    at: (node) => ({ oneOf: [node, { type: "boolean" }] }),
    wrap: (value) => value,
    field: "$",
  },
];

const rows: { node: Raw; fits: string | number; misses: string | number }[] = [
  {
    node: { type: "string", enum: ["ab", "abcd"], maxLength: 3 },
    fits: "ab",
    misses: "abcd",
  },
  {
    node: { type: "string", enum: ["a", "ab"], minLength: 2 },
    fits: "ab",
    misses: "a",
  },
  {
    node: { type: "string", enum: ["ABC", "abc"], pattern: "^[a-z]+$" },
    fits: "abc",
    misses: "ABC",
  },
  {
    node: { type: "number", enum: [1, 10], minimum: 5 },
    fits: 10,
    misses: 1,
  },
  {
    node: { type: "integer", enum: [1, 10], maximum: 5 },
    fits: 1,
    misses: 10,
  },
];

/** A `const` node admits one value, so the fitting and violating nodes differ. */
const constRows: { fits: Raw; misses: Raw; value: string | number }[] = [
  {
    fits: { type: "string", const: "abcd", maxLength: 4 },
    misses: { type: "string", const: "abcd", maxLength: 3 },
    value: "abcd",
  },
  {
    fits: { type: "string", const: "ab", minLength: 2 },
    misses: { type: "string", const: "ab", minLength: 3 },
    value: "ab",
  },
  {
    fits: { type: "string", const: "abc", pattern: "^a" },
    misses: { type: "string", const: "abc", pattern: "^b" },
    value: "abc",
  },
  {
    fits: { type: "number", const: 10, minimum: 10 },
    misses: { type: "number", const: 10, minimum: 11 },
    value: 10,
  },
  {
    fits: { type: "number", const: 10, maximum: 10 },
    misses: { type: "number", const: 10, maximum: 9 },
    value: 10,
  },
];

function expectRefused(value: unknown, schema: Raw, field: string): void {
  const found = findings(value, schema);
  expect(
    found.some((finding) => finding.startsWith(`${field}:`)),
    `${JSON.stringify(schema)}: ${found.join("; ")}`,
  ).toBe(true);
}

describe("typed enum and const sibling constraints", () => {
  it("refuses a member violating a sibling constraint and accepts a satisfying one, at every position", () => {
    for (const { name, at, wrap, field } of positions) {
      for (const { node, fits, misses } of rows) {
        const label = `${name} ${JSON.stringify(node)}`;
        expect(findings(wrap(fits), at(node)), label).toEqual([]);
        expectRefused(wrap(misses), at(node), field);
      }
      for (const { fits, misses, value } of constRows) {
        const label = `${name} ${JSON.stringify(fits)}`;
        expect(findings(wrap(value), at(fits)), label).toEqual([]);
        expectRefused(wrap(value), at(misses), field);
      }
    }
  });

  it("refuses a propertyNames key violating a sibling constraint of its enum or const", () => {
    const keyed = (propertyNames: Raw): Raw => ({
      type: "object",
      propertyNames,
    });
    for (const { node, fits, misses } of rows) {
      if (node.type !== "string") continue;
      expect(findings({ [fits]: 1 }, keyed(node))).toEqual([]);
      expectRefused({ [misses]: 1 }, keyed(node), `$.${misses}`);
    }
    for (const { fits, misses, value } of constRows) {
      if (fits.type !== "string") continue;
      expect(findings({ [value]: 1 }, keyed(fits))).toEqual([]);
      expectRefused({ [value]: 1 }, keyed(misses), `$.${value}`);
    }
  });
});
