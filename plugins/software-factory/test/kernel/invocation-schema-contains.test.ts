import { describe, expect, it } from "bun:test";
import { validateAgainstFlatSchema } from "../../src/kernel/invocation-schema.js";
import { evaluateFlatSchema } from "../../src/kernel/invocation-schema-validate.js";
import type { JsonNode } from "../../src/kernel/json-schema-types.js";

type Raw = Record<string, unknown>;

const findings = (value: unknown, schema: Raw): string[] =>
  validateAgainstFlatSchema(value, schema as unknown as JsonNode);

const object = (properties: Raw): Raw => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

/** Every position an array node can sit in, with the field its refusal names. */
const positions: {
  at: (node: Raw) => Raw;
  wrap: (array: unknown[]) => unknown;
  field: string;
}[] = [
  { at: (node) => node, wrap: (array) => array, field: "$" },
  {
    at: (node) => object({ list: node }),
    wrap: (array) => ({ list: array }),
    field: "$.list",
  },
  {
    at: (node) => ({ type: "array", items: node }),
    wrap: (array) => [array],
    field: "$[0]",
  },
  {
    at: (node) => ({ allOf: [{ type: "array" }, node] }),
    wrap: (array) => array,
    field: "$",
  },
  {
    at: (node) => ({ anyOf: [node, { type: "string" }] }),
    wrap: (array) => array,
    field: "$",
  },
  {
    at: (node) => ({ oneOf: [node, { type: "string" }] }),
    wrap: (array) => array,
    field: "$",
  },
];

describe("contains schema evaluation", () => {
  it("counts only elements satisfying untyped and allOf contains constraints", () => {
    const rows: { contains: Raw; hit: unknown; miss: unknown }[] = [
      { contains: { minimum: 3 }, hit: 3, miss: 2 },
      { contains: { maximum: 3 }, hit: 3, miss: 4 },
      { contains: { minLength: 2 }, hit: "ab", miss: "a" },
      { contains: { maxLength: 2 }, hit: "ab", miss: "abc" },
      { contains: { pattern: "^a" }, hit: "a", miss: "b" },
      {
        contains: { allOf: [{ type: "string" }, { minLength: 2 }] },
        hit: "ab",
        miss: "a",
      },
      {
        contains: { allOf: [{ maximum: 3 }, { type: "integer" }] },
        hit: 3,
        miss: 4,
      },
      { contains: { type: "string", minLength: 2 }, hit: "ab", miss: "a" },
    ];
    for (const row of rows) {
      // Both the typed array Zod compiles itself and the untyped node it drops.
      for (const base of [{ type: "array" }, {}] as Raw[]) {
        for (const { at, wrap, field } of positions) {
          const node = { ...base, contains: row.contains };
          const single = at(node);
          const ranged = at({ ...node, minContains: 2, maxContains: 2 });
          const label = JSON.stringify(ranged);
          const refused = (schema: Raw, array: unknown[]) => {
            const found = findings(wrap(array), schema);
            expect(
              found.some((finding) => finding.startsWith(`${field}:`)),
              `${label} ${JSON.stringify(array)}: ${found.join("; ")}`,
            ).toBe(true);
          };
          expect(findings(wrap([row.miss, row.hit]), single), label).toEqual(
            [],
          );
          refused(single, [row.miss]);
          refused(single, []);
          expect(
            findings(wrap([row.hit, row.miss, row.hit]), ranged),
            label,
          ).toEqual([]);
          refused(ranged, [row.hit, row.miss]);
          refused(ranged, [row.hit, row.hit, row.hit]);
        }
      }
    }
  });

  it("names the array and the count bound that failed", () => {
    const schema = {
      type: "array",
      contains: { type: "string", minLength: 2 },
      maxContains: 1,
    };
    expect(findings(["a"], schema)).toEqual([
      "$: Array must contain at least 1 matching element; found 0",
    ]);
    expect(findings(["ab", "cd"], schema)).toEqual([
      "$: Array must contain at most 1 matching element",
    ]);
  });

  it("accepts any array when minContains is 0, up to maxContains", () => {
    const schema = { contains: { minimum: 3 }, minContains: 0, maxContains: 1 };
    expect(findings([], schema)).toEqual([]);
    expect(findings([1, 3], schema)).toEqual([]);
    expect(findings([3, 4], schema)).not.toEqual([]);
  });

  it("faults on a contains subschema the evaluator cannot compile", () => {
    const evaluation = evaluateFlatSchema(["a"], {
      type: "array",
      contains: { not: { type: "string" } },
    } as unknown as JsonNode);
    expect(evaluation.findings).toEqual([]);
    expect(evaluation.fault).toContain("evaluator failed");
  });
});
