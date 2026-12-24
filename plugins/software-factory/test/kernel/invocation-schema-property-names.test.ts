import { describe, expect, it } from "bun:test";
import { narrowingAdvisories } from "../../src/kernel/acceptance/advisory.js";
import { validateAgainstFlatSchema } from "../../src/kernel/invocation-schema.js";
import { evaluateFlatSchema } from "../../src/kernel/invocation-schema-validate.js";
import type { JsonNode } from "../../src/kernel/json-schema-types.js";

describe("propertyNames schema evaluation", () => {
  const keyed = (propertyNames: unknown): JsonNode =>
    ({ type: "object", propertyNames }) as unknown as JsonNode;
  const lower = "^[a-z]+$";
  const rows: { names: unknown; fits: string; misses: string }[] = [
    { names: { maxLength: 3 }, fits: "abc", misses: "abcd" },
    { names: { minLength: 2 }, fits: "ab", misses: "a" },
    { names: { pattern: lower }, fits: "abc", misses: "ABC" },
    { names: { allOf: [{ maxLength: 3 }] }, fits: "abc", misses: "abcd" },
    {
      names: { allOf: [{ type: "string" }, { maxLength: 3 }] },
      fits: "abc",
      misses: "abcd",
    },
    {
      names: { allOf: [{ maxLength: 3 }, { type: "string" }] },
      fits: "abc",
      misses: "abcd",
    },
    {
      names: { allOf: [{ type: "string" }, { minLength: 2 }] },
      fits: "ab",
      misses: "a",
    },
    {
      names: { allOf: [{ pattern: lower }, { type: "string" }] },
      fits: "abc",
      misses: "ABC",
    },
    {
      names: { type: "string", allOf: [{ maxLength: 3 }] },
      fits: "abc",
      misses: "abcd",
    },
    {
      names: { anyOf: [{ minLength: 2 }, { type: "integer" }] },
      fits: "ab",
      misses: "a",
    },
    {
      names: { oneOf: [{ minLength: 2 }, { type: "integer" }] },
      fits: "ab",
      misses: "a",
    },
    {
      names: { anyOf: [{ allOf: [{ maxLength: 3 }] }, { type: "integer" }] },
      fits: "abc",
      misses: "abcd",
    },
    {
      names: { oneOf: [{ allOf: [{ pattern: lower }] }, { type: "integer" }] },
      fits: "abc",
      misses: "ABC",
    },
    // `oneOf` over untyped branches: exactly one fits, none fits, both fit.
    {
      names: { oneOf: [{ maxLength: 2 }, { minLength: 4 }] },
      fits: "ab",
      misses: "abc",
    },
    {
      names: { allOf: [{ oneOf: [{ maxLength: 3 }, { minLength: 2 }] }] },
      fits: "a",
      misses: "ab",
    },
    // Zod compiles `enum` alone and drops the sibling limit.
    {
      names: { enum: ["ab", "abcd"], maxLength: 3 },
      fits: "ab",
      misses: "abcd",
    },
  ];

  it("refuses a key violating propertyNames and accepts a satisfying one, at every position", () => {
    const positions: {
      name: string;
      schema: (names: unknown) => unknown;
      wrap: (key: string) => unknown;
      prefix: string;
    }[] = [
      {
        name: "top level",
        schema: keyed,
        wrap: (key) => ({ [key]: 1 }),
        prefix: "$",
      },
      {
        name: "untyped object",
        schema: (propertyNames) => ({ propertyNames }),
        wrap: (key) => ({ [key]: 1 }),
        prefix: "$",
      },
      {
        name: "properties",
        schema: (names) => ({
          type: "object",
          properties: { map: keyed(names) },
        }),
        wrap: (key) => ({ map: { [key]: 1 } }),
        prefix: "$.map",
      },
      {
        name: "items",
        schema: (names) => ({ type: "array", items: keyed(names) }),
        wrap: (key) => [{ [key]: 1 }],
        prefix: "$[0]",
      },
      {
        name: "allOf",
        schema: (names) => ({ allOf: [{ type: "object" }, keyed(names)] }),
        wrap: (key) => ({ [key]: 1 }),
        prefix: "$",
      },
    ];
    for (const position of positions) {
      for (const row of rows) {
        const schema = position.schema(row.names) as JsonNode;
        const label = `${position.name} ${JSON.stringify(row.names)}`;
        expect(
          validateAgainstFlatSchema(position.wrap(row.fits), schema),
          label,
        ).toEqual([]);
        const findings = validateAgainstFlatSchema(
          position.wrap(row.misses),
          schema,
        );
        const field = `${position.prefix}.${row.misses}:`;
        expect(
          findings.some((finding) => finding.startsWith(field)),
          `${label}: ${findings.join("; ")}`,
        ).toBe(true);
      }
    }
  });

  it("counts only elements whose keys satisfy propertyNames toward contains, at every position", () => {
    type Raw = Record<string, unknown>;
    const positions: {
      at: (node: Raw) => unknown;
      wrap: (array: unknown[]) => unknown;
      field: string;
    }[] = [
      { at: (node) => node, wrap: (array) => array, field: "$" },
      {
        at: (node) => ({ type: "object", properties: { list: node } }),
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
    ];
    for (const row of rows) {
      const hit = { [row.fits]: 1 };
      const miss = { [row.misses]: 1 };
      for (const contains of [
        { type: "object", propertyNames: row.names },
        { propertyNames: row.names },
      ]) {
        for (const { at, wrap, field } of positions) {
          const node = { type: "array", contains };
          const single = at(node) as JsonNode;
          const ranged = at({
            ...node,
            minContains: 2,
            maxContains: 2,
          }) as JsonNode;
          const label = JSON.stringify(ranged);
          const refused = (schema: JsonNode, array: unknown[]) => {
            const found = validateAgainstFlatSchema(wrap(array), schema);
            expect(found, label).toHaveLength(1);
            expect(found[0], label).toStartWith(`${field}: Array must contain`);
          };
          expect(
            validateAgainstFlatSchema(wrap([miss, hit]), single),
            label,
          ).toEqual([]);
          refused(single, [miss]);
          expect(
            validateAgainstFlatSchema(wrap([hit, miss, hit]), ranged),
            label,
          ).toEqual([]);
          refused(ranged, [hit, miss]);
          refused(ranged, [hit, hit, hit]);
        }
      }
    }
  });

  it("reports one finding for a key the schema library already refuses", () => {
    for (const names of [
      { type: "string", pattern: lower },
      { pattern: lower },
    ]) {
      const findings = validateAgainstFlatSchema({ ABC: 1 }, keyed(names));
      expect(findings).toHaveLength(1);
      expect(findings[0]).toStartWith("$.ABC: ");
    }
  });

  it("faults on an unsupported propertyNames keyword instead of accepting, also under contains", () => {
    const names = keyed({ allOf: [{ not: { type: "string" } }] });
    const contained = { type: "array", contains: names } as unknown as JsonNode;
    for (const evaluation of [
      evaluateFlatSchema({ a: 1 }, names),
      evaluateFlatSchema([{ a: 1 }], contained),
    ]) {
      expect(evaluation.fault).toContain("evaluator failed");
    }
  });

  it("reports a narrowed propertyNames refusal as an advisory", () => {
    const advisories = narrowingAdvisories("abcd: 1\n", {
      base: keyed({ type: "string" }),
      narrowed: keyed({ allOf: [{ maxLength: 3 }] }),
    });
    expect(advisories).toHaveLength(1);
    expect(advisories[0]).toStartWith("invocation schema: $.abcd: ");
  });
});
