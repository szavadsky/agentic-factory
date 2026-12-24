import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { narrowingAdvisories } from "../../src/kernel/acceptance/advisory.js";
import {
  invocationSchemas,
  validateAgainstFlatSchema,
} from "../../src/kernel/invocation-schema.js";
import { evaluateFlatSchema } from "../../src/kernel/invocation-schema-validate.js";
import type { JsonNode } from "../../src/kernel/json-schema-types.js";
import { kernelStepOutcomeContract } from "../../src/kernel/outcome.js";
import { OUTCOME_SCHEMAS } from "../../src/kernel/outcome-schemas.js";
import { entryByKind, type SchemaObj } from "./invocation-schema-helpers.js";

describe("flat schema evaluation", () => {
  const object = (
    properties: Record<string, unknown>,
    required: string[] = Object.keys(properties),
  ): Record<string, unknown> => ({
    type: "object",
    properties,
    required,
    additionalProperties: false,
  });

  it("accepts a fitting payload and refuses a misfit on every shipped construct, naming the field", () => {
    const cases: {
      name: string;
      schema: Record<string, unknown>;
      fits: unknown;
      misses: unknown;
      field: string;
    }[] = [
      {
        name: "enum",
        schema: object({
          status: { type: "string", enum: ["done", "blocked"] },
        }),
        fits: { status: "done" },
        misses: { status: "upscope" },
        field: "$.status",
      },
      {
        name: "required field",
        schema: object({
          summary: { type: "string" },
          decision: { type: "string" },
        }),
        fits: { summary: "ok", decision: "continue" },
        misses: { summary: "ok" },
        field: "$.decision",
      },
      {
        name: "unknown field",
        schema: object({ summary: { type: "string" } }),
        fits: { summary: "ok" },
        misses: { summary: "ok", extra: 1 },
        field: "$.extra",
      },
      {
        name: "property type",
        schema: object({ summary: { type: "string" } }),
        fits: { summary: "ok" },
        misses: { summary: 7 },
        field: "$.summary",
      },
      {
        name: "array type",
        schema: object({
          items: { type: "array", items: { type: "string" } },
        }),
        fits: { items: ["a"] },
        misses: { items: "a" },
        field: "$.items",
      },
      {
        name: "string minLength",
        schema: object({ text: { type: "string", minLength: 1 } }),
        fits: { text: "one" },
        misses: { text: "" },
        field: "$.text",
      },
      {
        name: "string pattern",
        schema: object({ slug: { type: "string", pattern: "\\S" } }),
        fits: { slug: "alpha" },
        misses: { slug: "   " },
        field: "$.slug",
      },
      {
        name: "array items",
        schema: object({
          concerns: {
            type: "array",
            items: object({
              kind: { type: "string", enum: ["debt", "risk"] },
              text: { type: "string", minLength: 1 },
            }),
          },
        }),
        fits: { concerns: [{ kind: "debt", text: "one" }] },
        misses: { concerns: [{ kind: "debt", text: "" }] },
        field: "$.concerns[0].text",
      },
      {
        name: "array minItems",
        schema: object({
          items: {
            type: "array",
            minItems: 1,
            items: { type: "string" },
          },
        }),
        fits: { items: ["a"] },
        misses: { items: [] },
        field: "$.items",
      },
      {
        name: "integer",
        schema: object({ revision: { type: "integer" } }),
        fits: { revision: 2 },
        misses: { revision: 1.5 },
        field: "$.revision",
      },
      {
        name: "number minimum",
        schema: object({ count: { type: "number", minimum: 1 } }),
        fits: { count: 1 },
        misses: { count: 0 },
        field: "$.count",
      },
      {
        name: "number maximum",
        schema: object({ count: { type: "number", maximum: 3 } }),
        fits: { count: 3 },
        misses: { count: 4 },
        field: "$.count",
      },
      {
        name: "number exclusiveMinimum",
        schema: object({
          count: { type: "integer", exclusiveMinimum: 0 },
        }),
        fits: { count: 1 },
        misses: { count: 0 },
        field: "$.count",
      },
      {
        name: "boolean",
        schema: object({ goal: { type: "boolean" } }),
        fits: { goal: false },
        misses: { goal: "no" },
        field: "$.goal",
      },
      {
        name: "anyOf union",
        schema: object({
          route: {
            anyOf: [
              { type: "string", enum: ["task", "stall"] },
              object({ architect: { type: "string", minLength: 1 } }),
            ],
          },
        }),
        fits: { route: { architect: "main" } },
        misses: { route: { architect: "" } },
        field: "$.route.architect",
      },
    ];
    for (const row of cases) {
      const schema = row.schema as unknown as JsonNode;
      expect(validateAgainstFlatSchema(row.fits, schema), row.name).toEqual([]);
      const findings = validateAgainstFlatSchema(row.misses, schema);
      expect(findings.length, row.name).toBeGreaterThan(0);
      expect(
        findings.some((finding) => finding.startsWith(`${row.field}:`)),
        `${row.name}: ${findings.join("; ")}`,
      ).toBe(true);
    }
  });

  it("evaluates oneOf as exactly one matching branch", () => {
    const schema = object({
      value: {
        oneOf: [
          { type: "integer", minimum: 0 },
          { type: "integer", maximum: 10 },
        ],
      },
    }) as unknown as JsonNode;
    expect(validateAgainstFlatSchema({ value: 20 }, schema)).toEqual([]);
    const both = validateAgainstFlatSchema({ value: 5 }, schema);
    expect(both).toHaveLength(1);
    expect(both[0]).toMatch(/^\$\.value: /);
  });

  it("refuses payloads violating any allOf branch constraint, top level or nested, in either branch order", () => {
    const cases: {
      name: string;
      schema: Record<string, unknown>;
      fits: unknown;
      misses: unknown;
      field: string;
    }[] = [
      {
        name: "allOf integer then maximum",
        schema: { allOf: [{ type: "integer" }, { maximum: 3 }] },
        fits: 2,
        misses: 10,
        field: "$",
      },
      {
        name: "allOf maximum then integer",
        schema: { allOf: [{ maximum: 3 }, { type: "integer" }] },
        fits: 2,
        misses: 10,
        field: "$",
      },
      {
        name: "allOf number then minimum",
        schema: { allOf: [{ type: "number" }, { minimum: 0 }] },
        fits: 0,
        misses: -1,
        field: "$",
      },
      {
        name: "allOf string then minLength",
        schema: { allOf: [{ type: "string" }, { minLength: 2 }] },
        fits: "ab",
        misses: "",
        field: "$",
      },
      {
        name: "allOf string then maxLength",
        schema: { allOf: [{ type: "string" }, { maxLength: 3 }] },
        fits: "abc",
        misses: "abcd",
        field: "$",
      },
      {
        name: "allOf string then pattern",
        schema: { allOf: [{ type: "string" }, { pattern: "^a" }] },
        fits: "alpha",
        misses: "beta",
        field: "$",
      },
      {
        name: "allOf nested property integer then maximum",
        schema: object({
          count: { allOf: [{ type: "integer" }, { maximum: 3 }] },
        }),
        fits: { count: 2 },
        misses: { count: 10 },
        field: "$.count",
      },
      {
        name: "allOf nested property maxLength then string",
        schema: object({
          text: { allOf: [{ maxLength: 3 }, { type: "string" }] },
        }),
        fits: { text: "abc" },
        misses: { text: "abcd" },
        field: "$.text",
      },
      {
        name: "allOf nested array items integer then minimum",
        schema: object({
          counts: {
            type: "array",
            items: { allOf: [{ type: "integer" }, { minimum: 0 }] },
          },
        }),
        fits: { counts: [0, 2] },
        misses: { counts: [0, -1] },
        field: "$.counts[1]",
      },
    ];
    for (const row of cases) {
      const schema = row.schema as unknown as JsonNode;
      expect(validateAgainstFlatSchema(row.fits, schema), row.name).toEqual([]);
      const findings = validateAgainstFlatSchema(row.misses, schema);
      expect(findings.length, row.name).toBeGreaterThan(0);
      expect(
        findings.some((finding) => finding.startsWith(`${row.field}:`)),
        `${row.name}: ${findings.join("; ")}`,
      ).toBe(true);
    }
    expect(
      validateAgainstFlatSchema("text", {
        allOf: [{ minimum: 0 }, { type: "string" }],
      } as unknown as JsonNode),
    ).toEqual([]);
  });

  it("refuses misfit payloads against a shipped step schema with the field named", () => {
    const contract = kernelStepOutcomeContract("architect");
    const schema = entryByKind(
      invocationSchemas({
        step: "architect",
        prompt: "architect",
        expectation: contract.expectation,
        outcomeSchema: contract.schema,
        isTaskStep: false,
      }),
      "outcome",
    ).schema;
    const example = (
      (schema as SchemaObj).examples as Record<string, unknown>[]
    )[0];
    if (example === undefined) throw new Error("shipped schema has no example");
    const refused = (value: Record<string, unknown>, field: string) => {
      const findings = validateAgainstFlatSchema(value, schema);
      expect(
        findings.some((finding) => finding.startsWith(`${field}:`)),
        `${field}: ${findings.join("; ")}`,
      ).toBe(true);
    };
    refused({ ...example, status: "upscope" }, "$.status");
    refused({ ...example, summary: 7 }, "$.summary");
    refused({ ...example, decision: "maybe" }, "$.decision");
    refused({ ...example, extra: true }, "$.extra");
    refused(
      {
        ...example,
        concerns: [{ kind: "debt", calibration: "fyi", text: "" }],
      },
      "$.concerns[0].text",
    );
    const { summary: _summary, ...withoutSummary } = example;
    refused(withoutSummary, "$.summary");
  });

  it("reports an evaluator fault instead of throwing", () => {
    const schema = object({
      value: { type: "string", if: true },
    }) as unknown as JsonNode;
    const evaluation = evaluateFlatSchema({ value: "x" }, schema);
    expect(evaluation.findings).toEqual([]);
    expect(evaluation.fault).toContain("evaluator failed");
    expect(evaluation.fault).toContain("Conditional schemas");
    expect(validateAgainstFlatSchema({ value: "x" }, schema)[0]).toBe(
      evaluation.fault,
    );
  });
});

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

  it("refuses payloads fitting no anyOf/oneOf allOf branch, top level or nested", () => {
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
      }
    }
    const fault = evaluateFlatSchema(2, {
      oneOf: [{ not: { type: "string" } }, { type: "integer" }],
    } as unknown as JsonNode);
    expect(fault.findings).toEqual([]);
    expect(fault.fault).toContain("evaluator failed");
  });
});

describe("invocation schema notes", () => {
  it("reports a refused example as an entry note instead of throwing", () => {
    const outcomeSchema = OUTCOME_SCHEMAS.implement.extend({
      note: z
        .string()
        .regex(/^EXAMPLE NOTE$/i)
        .optional(),
    });
    const outcome = entryByKind(
      invocationSchemas({
        step: "implement",
        prompt: "implementer",
        expectation: "any",
        outcomeSchema,
        isTaskStep: true,
        taskKind: "development",
        extraFields: ["note"],
      }),
      "outcome",
    );
    expect(outcome.notes).toHaveLength(1);
    expect(outcome.notes?.[0]).toContain(
      'invocation schema: "outcome" rejected its own example',
    );
    expect(outcome.notes?.[0]).toContain("$.note:");
    expect((outcome.schema as SchemaObj).examples).toHaveLength(1);
  });

  it("reports an evaluator fault as an entry note instead of throwing", () => {
    const outcomeSchema = OUTCOME_SCHEMAS.implement.meta({
      unevaluatedProperties: false,
    });
    const outcome = entryByKind(
      invocationSchemas({
        step: "implement",
        prompt: "implementer",
        expectation: "any",
        outcomeSchema,
        isTaskStep: true,
        taskKind: "spike",
      }),
      "outcome",
    );
    expect(outcome.notes).toHaveLength(1);
    expect(outcome.notes?.[0]).toContain(
      'invocation schema: "outcome" example evaluation failed',
    );
    expect(outcome.notes?.[0]).toContain(
      "unevaluatedProperties is not supported",
    );
  });

  it("returns a narrowing advisory for an evaluator fault and never throws", () => {
    const text = "status: done\nsummary: legal\n";
    const base = {
      type: "object",
      properties: {
        status: { type: "string" },
        summary: { type: "string" },
      },
      required: ["status", "summary"],
      additionalProperties: false,
    } as unknown as JsonNode;
    expect(narrowingAdvisories(text, { base, narrowed: base })).toEqual([]);
    const narrowed = {
      type: "object",
      properties: {
        status: { type: "string" },
        summary: { type: "string", if: true },
      },
      required: ["status", "summary"],
      additionalProperties: false,
    } as unknown as JsonNode;
    const advisories = narrowingAdvisories(text, { base, narrowed });
    expect(advisories).toHaveLength(1);
    expect(advisories[0]).toContain("invocation schema: $: evaluator failed");
    expect(advisories[0]).toContain("Conditional schemas");
  });
});
