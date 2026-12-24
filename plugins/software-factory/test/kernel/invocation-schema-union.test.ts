import { describe, expect, it } from "bun:test";
import { validateAgainstFlatSchema } from "../../src/kernel/invocation-schema.js";
import { evaluateFlatSchema } from "../../src/kernel/invocation-schema-validate.js";
import type { JsonNode } from "../../src/kernel/json-schema-types.js";

describe("union schema evaluation", () => {
  const object = (
    properties: Record<string, unknown>,
    required: string[] = Object.keys(properties),
  ): Record<string, unknown> => ({
    type: "object",
    properties,
    required,
    additionalProperties: false,
  });

  it("refuses payloads fitting no anyOf/oneOf branch, top level or nested", () => {
    const rows: {
      untyped: Record<string, unknown>;
      typed: Record<string, unknown>;
      fits: unknown[];
      misses: unknown;
    }[] = [
      {
        untyped: { allOf: [{ type: "string" }, { minLength: 2 }] },
        typed: { type: "string", enum: ["x"] },
        fits: ["ab", "x"],
        misses: "",
      },
      {
        untyped: { allOf: [{ type: "integer" }, { maximum: 3 }] },
        typed: { type: "integer", minimum: 10 },
        fits: [2, 10],
        misses: 5,
      },
      {
        untyped: { allOf: [{ type: "string" }, { pattern: "^a" }] },
        typed: { type: "string", enum: ["beta"] },
        fits: ["alpha", "beta"],
        misses: "gamma",
      },
      {
        untyped: { minimum: 3 },
        typed: { type: "string" },
        fits: [3],
        misses: 2,
      },
      {
        untyped: { maximum: 3 },
        typed: { type: "string" },
        fits: [3],
        misses: 4,
      },
      {
        untyped: { minLength: 2 },
        typed: { type: "integer" },
        fits: ["ab"],
        misses: "",
      },
      {
        untyped: { maxLength: 2 },
        typed: { type: "integer" },
        fits: ["ab"],
        misses: "abc",
      },
      {
        untyped: { pattern: "^a" },
        typed: { type: "integer" },
        fits: ["a"],
        misses: "b",
      },
    ];
    const refused = (
      schema: unknown,
      fits: unknown[],
      miss: unknown,
      prefix: string,
    ) => {
      for (const fit of fits) {
        expect(validateAgainstFlatSchema(fit, schema as JsonNode)).toEqual([]);
      }
      const findings = validateAgainstFlatSchema(miss, schema as JsonNode);
      expect(
        findings.some((finding) => finding.startsWith(`${prefix}:`)),
        `${prefix}: ${findings.join("; ")}`,
      ).toBe(true);
    };
    for (const combinator of ["anyOf", "oneOf"] as const) {
      for (const row of rows) {
        const union = { [combinator]: [row.untyped, row.typed] };
        refused(union, row.fits, row.misses, "$");
        const nested = object({ value: union });
        refused(
          nested,
          row.fits.map((value) => ({ value })),
          { value: row.misses },
          "$.value",
        );
        const listed = object({ values: { type: "array", items: union } });
        refused(
          listed,
          [{ values: row.fits }],
          { values: [row.misses] },
          "$.values[0]",
        );
      }
    }
    const fault = evaluateFlatSchema(2, {
      oneOf: [{ not: { type: "string" } }, { type: "integer" }],
    } as unknown as JsonNode);
    expect(fault.findings).toEqual([]);
    expect(fault.fault).toContain("evaluator failed");
  });

  it("refuses payloads no union branch fits under additionalProperties beside patternProperties", () => {
    const branches = [
      { allOf: [{ type: "integer" }, { maximum: 3 }] },
      { type: "boolean" },
    ];
    for (const union of [{ anyOf: branches }, { oneOf: branches }]) {
      const schema = {
        type: "object",
        patternProperties: { "^q": { type: "string" } },
        additionalProperties: union,
      } as unknown as JsonNode;
      expect(validateAgainstFlatSchema({ q: "x", f: 2 }, schema)).toEqual([]);
      for (const miss of ["x", 10]) {
        const findings = validateAgainstFlatSchema({ f: miss }, schema);
        expect(
          findings.some((finding) => finding.startsWith("$.f:")),
          `${String(miss)}: ${findings.join("; ")}`,
        ).toBe(true);
      }
    }
  });
});
