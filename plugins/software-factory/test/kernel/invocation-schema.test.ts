import { describe, expect, it } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import { stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { narrowingAdvisories } from "../../src/kernel/acceptance/advisory.js";
import { classSchema } from "../../src/kernel/flow-types.js";
import { infraSchema } from "../../src/kernel/infra.js";
import {
  flattenJsonSchema,
  invocationSchemas,
} from "../../src/kernel/invocation-schema.js";
import type { InvocationSchemaContract } from "../../src/kernel/invocation-schema-types.js";
import { holdFileSchema } from "../../src/kernel/mailbox/steer.js";
import {
  NARROWED_OUTCOME_SCHEMAS,
  OUTCOME_SCHEMAS,
} from "../../src/kernel/outcome-schemas.js";
import type { OutcomeExpectation } from "../../src/kernel/outcome-types.js";
import { authoredTaskFrontmatterSchema } from "../../src/kernel/prompt-schema.js";
import {
  containsRefOrDefs,
  itemsOf,
  missingDescriptions,
  narrowedOffer,
  offerOf,
  props,
  type SchemaObj,
} from "./invocation-schema-helpers.js";

type Contract = InvocationSchemaContract;
type Removed = readonly string[];

const IMPLEMENT_REMOVED = [
  "forward",
  "upscope",
  "changeSummary",
  "cicdConcern",
];
const REVIEW_REMOVED = ["forward", "upscope", "changeSummary"];
const SHIPPED: readonly [string, string, OutcomeExpectation, Removed][] = [
  ["general", "general", "any", ["forward"]],
  ["implement", "implementer", "any", IMPLEMENT_REMOVED],
  ["review", "reviewer", "review", REVIEW_REMOVED],
  ["adjudication", "adjudicator", "review", REVIEW_REMOVED],
  ["qa", "qa", "qa", ["forward", "upscope"]],
  ["architect", "architect", "architect", ["forward"]],
  ["pm", "pm", "any", ["forward"]],
  ["plan-checker", "plan-checker", "any", ["forward"]],
  ["plan-review", "review-architect", "any", ["forward"]],
  ["packprep", "pack-preparer", "any", ["forward"]],
  ["planreturn", "architect-review-return", "any", ["forward"]],
];

function entryOf(entries: ReturnType<typeof invocationSchemas>, kind: string) {
  const entry = entries.find((candidate) => candidate.kind === kind);
  if (!entry) throw new Error(`missing schema entry for kind "${kind}"`);
  return entry;
}

function kinds(entries: ReturnType<typeof invocationSchemas>): string {
  return entries.map((entry) => entry.kind).join(",");
}

function contractFor(
  outcomeSchema: Contract["outcomeSchema"],
  prompt: string,
  expectation: OutcomeExpectation,
  overrides: Partial<Contract> = {},
): Contract {
  return {
    prompt,
    expectation,
    outcomeSchema,
    isTaskStep: false,
    ...overrides,
  };
}

function variant(contract: Contract, overrides: Partial<Contract>): Contract {
  return { ...contract, ...overrides };
}

function enumOf(node: SchemaObj | undefined): unknown[] {
  return Array.isArray(node?.enum) ? node.enum : [];
}

function concern(extra: SchemaObj = {}): SchemaObj {
  return { kind: "debt", calibration: "fyi", text: "x", ...extra };
}

function note(path: string, message: string): string {
  return `invocation schema: $.${path}: ${message}`;
}

/** The export itself, not only the notes: the table's offer, left unsealed. */
function expectExportedOffer(
  contract: Contract,
  removed: Removed,
  base: SchemaObj,
  schema: SchemaObj,
  added: readonly string[],
): void {
  const label = `${contract.prompt}/${contract.expectation}/${contract.isTaskStep}`;
  const taskStep = contract.isTaskStep === true;
  const baseProps = props(base);
  const offered = props(schema);
  const verdict = contract.lastCall ? "changes" : undefined;
  expect(offerOf(schema), label).toEqual(
    narrowedOffer(
      base,
      removed,
      { status: taskStep ? undefined : "upscope", verdict },
      added,
    ),
  );
  expect(offerOf(itemsOf(offered.concerns)), label).toEqual(
    narrowedOffer(
      itemsOf(baseProps.concerns),
      contract.expectation === "review" ? [] : ["dismiss"],
      { kind: taskStep ? undefined : "upscope" },
    ),
  );
  if (baseProps.steerRoutes) {
    expect(offerOf(itemsOf(offered.steerRoutes)), label).toEqual(
      narrowedOffer(
        itemsOf(baseProps.steerRoutes),
        contract.epicsAttributable === false ? ["epics"] : [],
      ),
    );
  }
  if (baseProps.qa) {
    expect(offerOf(offered.qa), label).toEqual(
      narrowedOffer(baseProps.qa, [], { verdict }),
    );
  }
}

describe("flattenJsonSchema", () => {
  it("inlines #/$defs references and refuses cycles", () => {
    const flat = flattenJsonSchema({
      type: "object",
      properties: { a: { $ref: "#/$defs/leaf", description: "kept" } },
      $defs: { leaf: { type: "string", minLength: 1 } },
    }) as SchemaObj;
    expect([
      containsRefOrDefs(flat),
      props(flat).a?.description,
      props(flat).a?.minLength,
    ]).toEqual([false, "kept", 1]);
    expect(() =>
      flattenJsonSchema({
        $ref: "#/$defs/a",
        $defs: { a: { $ref: "#/$defs/a" } },
      }),
    ).toThrow(/circular schema reference/);
  });
});

describe("invocationSchemas narrowing", () => {
  it("emits step deliverables and narrows task and hold deliverables", () => {
    const front = invocationSchemas(
      contractFor(OUTCOME_SCHEMAS.general, "front", "any", { step: "front" }),
    );
    const pm = invocationSchemas(
      contractFor(OUTCOME_SCHEMAS.pm, "pm", "any", { step: "pm" }),
    );
    expect(kinds(front)).toBe("outcome,class,task");
    expect(kinds(pm)).toBe("outcome,task,hold");
    expect(props(entryOf(front, "task").schema).kind).toBeUndefined();
    expect(props(entryOf(pm, "hold").schema).closedSeq).toBeUndefined();
  });

  it("keeps launched deliverable examples fitting their Zod schema with no narrowing note", () => {
    const zod: Record<string, { parse: (value: unknown) => unknown }> = {
      class: classSchema,
      task: authoredTaskFrontmatterSchema(),
      hold: holdFileSchema,
      infra: infraSchema,
    };
    const contract = contractFor(
      OUTCOME_SCHEMAS.outcome,
      "architect",
      "architect",
      { deliverables: ["outcome", "class", "task", "hold", "infra"] },
    );
    const entries = invocationSchemas(contract);
    expect(entries.every((entry) => !containsRefOrDefs(entry.schema))).toBe(
      true,
    );
    expect(
      entries.flatMap((entry) => missingDescriptions(entry.schema)),
    ).toEqual([]);
    for (const entry of entries) {
      const example = ((entry.schema as SchemaObj).examples as unknown[])[0];
      const parse =
        entry.kind === "outcome" ? contract.outcomeSchema : zod[entry.kind];
      if (!parse) throw new Error(`missing parser for kind "${entry.kind}"`);
      expect(() => parse.parse(example), entry.kind).not.toThrow();
      if (entry.kind === "outcome") {
        expect(
          narrowingAdvisories(stringifyYaml(example), contract),
          entry.kind,
        ).toEqual([]);
      }
    }
  });

  it("exports each shipped outcome's offer and names every narrowing difference from it", () => {
    const removable: Record<string, unknown> = {
      forward: [],
      upscope: "no",
      verdict: "approve",
      decision: "done",
      planCheck: { verdict: "progress" },
      decisions: [{ decision: "do", options: ["a"], rationale: "r" }],
      changeSummary: "changed",
      cicdConcern: { kind: "failing", summary: "red" },
    };
    const allFields = Object.keys(removable);
    function without(...fields: string[]): string[] {
      return allFields.filter((field) => !fields.includes(field));
    }
    const check = (contract: Contract, removed: Removed): void => {
      const label = `${contract.prompt}/${contract.expectation}/${contract.isTaskStep}`;
      const entry = entryOf(invocationSchemas(contract), "outcome");
      const schema = entry.schema as SchemaObj;
      const base = flattenJsonSchema(
        z.toJSONSchema(contract.outcomeSchema, { io: "input" }) as SchemaObj,
      ) as SchemaObj;
      const baseProps = props(base);
      const [example] = schema.examples as [Record<string, unknown>];
      const notes = (value: unknown): string[] =>
        narrowingAdvisories(stringifyYaml(value), contract);
      const keep = (kept: boolean, line: string): string[] =>
        kept ? [] : [line];
      const cases: [unknown, string[]][] = [[example, []]];
      const push = (value: unknown, expected: string[]): void => {
        cases.push([value, expected]);
      };

      for (const [field, value] of Object.entries(removable)) {
        const delivered = { ...example, [field]: value };
        if (field in baseProps) {
          const kept = !removed.includes(field);
          push(delivered, keep(kept, note(field, "unexpected field")));
        } else if (contract.outcomeSchema.safeParse(delivered).success) {
          // A field the schema never had earns no note.
          push(delivered, []);
        }
      }
      push({ ...example, concerns: [concern({ invented: 1 })] }, []);
      const taskStep = contract.isTaskStep === true;
      push(
        { ...example, status: "upscope" },
        keep(taskStep, note("status", 'unexpected value "upscope"')),
      );
      push(
        { ...example, concerns: [concern(), concern({ kind: "upscope" })] },
        keep(taskStep, note("concerns[1].kind", 'unexpected value "upscope"')),
      );
      const review = contract.expectation === "review";
      push(
        { ...example, concerns: [concern({ dismiss: "immaterial" })] },
        keep(review, note("concerns[0].dismiss", "unexpected field")),
      );
      if (baseProps.verdict !== undefined && !removed.includes("verdict")) {
        const kept = contract.lastCall !== true;
        push(
          { ...example, verdict: "changes" },
          keep(kept, note("verdict", 'unexpected value "changes"')),
        );
      }
      if (enumOf(props(baseProps.qa).verdict).includes("changes")) {
        const kept = contract.lastCall !== true;
        push(
          { ...example, qa: { verdict: "changes", findings: ["x"] } },
          keep(kept, note("qa.verdict", 'unexpected value "changes"')),
        );
      }
      if (props(itemsOf(baseProps.steerRoutes)).epics !== undefined) {
        const kept = contract.epicsAttributable !== false;
        push(
          {
            ...example,
            steerRoutes: [{ steer: "s1", route: "task", epics: ["alpha"] }],
          },
          keep(kept, note("steerRoutes[0].epics", "unexpected field")),
        );
      }
      const added =
        contract.expectation === "architect" && "decision" in baseProps
          ? ["decision"]
          : [];
      for (const key of added) {
        const { [key]: _removed, ...withoutKey } = example;
        push(withoutKey, [note(key, "missing required field")]);
      }
      expectExportedOffer(contract, removed, base, schema, added);
      expect(containsRefOrDefs(schema), label).toBe(false);
      expect(missingDescriptions(schema), label).toEqual([]);
      for (const [value, expected] of cases) {
        expect(contract.outcomeSchema.safeParse(value).success, label).toBe(
          true,
        );
        expect(notes(value), label).toEqual(expected);
      }
    };

    for (const [name, prompt, expectation, removed] of SHIPPED) {
      const outcomeSchema = NARROWED_OUTCOME_SCHEMAS[name];
      if (!outcomeSchema)
        throw new Error(`missing narrowed outcome schema for "${name}"`);
      check(contractFor(outcomeSchema, prompt, expectation), removed);
    }
    const task = variant(
      contractFor(OUTCOME_SCHEMAS.implement, "implementer", "any"),
      { isTaskStep: true },
    );
    check(task, ["forward", "upscope", "changeSummary", "cicdConcern"]);
    check(variant(task, { extraFields: ["upscope"] }), without("upscope"));
    check(
      variant(task, {
        taskKind: "development",
        requireChangeSummary: true,
        extraFields: ["changeSummary", "cicdConcern"],
      }),
      without("changeSummary", "cicdConcern"),
    );
    check(
      variant(contractFor(OUTCOME_SCHEMAS.review, "reviewer", "review"), {
        isTaskStep: true,
        lastCall: true,
      }),
      ["forward", "upscope", "changeSummary"],
    );
    check(
      variant(contractFor(OUTCOME_SCHEMAS.review, "reviewer", "review"), {
        isTaskStep: true,
        lastCall: true,
        requireChangeSummary: true,
        extraFields: ["changeSummary"],
      }),
      ["forward", "upscope"],
    );
    check(
      variant(contractFor(OUTCOME_SCHEMAS.qa, "qa", "qa"), {
        isTaskStep: true,
        lastCall: true,
      }),
      ["forward", "upscope"],
    );
    check(
      variant(contractFor(OUTCOME_SCHEMAS.pm, "pm", "any"), {
        epicsAttributable: false,
      }),
      ["forward"],
    );
    check(
      contractFor(OUTCOME_SCHEMAS.outcome, "architect", "architect"),
      without("decision", "decisions"),
    );
    const outcome = contractFor(OUTCOME_SCHEMAS.outcome, "pm", "any");
    check(outcome, allFields);
    check(
      variant(outcome, { isTaskStep: true, extraFields: ["upscope"] }),
      without("upscope"),
    );
  });

  it("notes an unoffered field even when its value is unusable, in delivered order", () => {
    const pm = contractFor(OUTCOME_SCHEMAS.outcome, "pm", "any");
    expect(
      narrowingAdvisories(
        stringifyYaml({ status: "done", summary: "x", verdict: "bogus" }),
        pm,
      ),
    ).toEqual([note("verdict", "unexpected field")]);
    expect(
      narrowingAdvisories(
        stringifyYaml({ status: "done", summary: "x", decision: 123 }),
        pm,
      ),
    ).toEqual([note("decision", "unexpected field")]);

    const architect = contractFor(
      OUTCOME_SCHEMAS.outcome,
      "architect",
      "architect",
    );
    expect(
      narrowingAdvisories(
        stringifyYaml({ status: "upscope", summary: "x", forward: [] }),
        architect,
      ),
    ).toEqual([
      note("decision", "missing required field"),
      note("status", 'unexpected value "upscope"'),
      note("forward", "unexpected field"),
    ]);
    expect(
      narrowingAdvisories(
        stringifyYaml({ forward: [], status: "upscope", summary: "x" }),
        architect,
      ),
    ).toEqual([
      note("decision", "missing required field"),
      note("forward", "unexpected field"),
      note("status", 'unexpected value "upscope"'),
    ]);
  });
});

describe("invocationSchemas Ajv strict mode", () => {
  it("compiles every emitted schema and validates each embedded example", () => {
    const contracts: Contract[] = [];
    for (const [name, prompt, expectation] of SHIPPED) {
      const outcomeSchema = NARROWED_OUTCOME_SCHEMAS[name];
      if (!outcomeSchema) {
        throw new Error(`missing narrowed outcome schema for "${name}"`);
      }
      contracts.push(contractFor(outcomeSchema, prompt, expectation));
    }
    const task = variant(
      contractFor(OUTCOME_SCHEMAS.implement, "implementer", "any"),
      { isTaskStep: true },
    );
    contracts.push(task);
    contracts.push(variant(task, { extraFields: ["upscope"] }));
    contracts.push(
      variant(task, {
        taskKind: "development",
        requireChangeSummary: true,
        extraFields: ["changeSummary", "cicdConcern"],
      }),
      variant(contractFor(OUTCOME_SCHEMAS.review, "reviewer", "review"), {
        isTaskStep: true,
        lastCall: true,
        requireChangeSummary: true,
        extraFields: ["changeSummary"],
      }),
      variant(contractFor(OUTCOME_SCHEMAS.qa, "qa", "qa"), {
        isTaskStep: true,
        lastCall: true,
      }),
      variant(contractFor(OUTCOME_SCHEMAS.pm, "pm", "any"), {
        epicsAttributable: false,
      }),
      contractFor(OUTCOME_SCHEMAS.outcome, "architect", "architect"),
      contractFor(OUTCOME_SCHEMAS.outcome, "pm", "any"),
      variant(contractFor(OUTCOME_SCHEMAS.outcome, "pm", "any"), {
        isTaskStep: true,
        extraFields: ["upscope"],
      }),
      contractFor(OUTCOME_SCHEMAS.general, "front", "any", { step: "front" }),
      contractFor(OUTCOME_SCHEMAS.pm, "pm", "any", { step: "pm" }),
      contractFor(OUTCOME_SCHEMAS.general, "front-type", "any", {
        step: "front-type",
      }),
      contractFor(OUTCOME_SCHEMAS.general, "infra", "any", { step: "infra" }),
      contractFor(OUTCOME_SCHEMAS.outcome, "architect", "architect", {
        deliverables: ["outcome", "class", "task", "hold", "infra"],
      }),
    );

    const ajv = new Ajv2020({ strict: true, validateFormats: false });
    const kinds = new Set<string>();
    let schemas = 0;
    for (const contract of contracts) {
      const label = `${contract.prompt}/${contract.expectation}`;
      for (const entry of invocationSchemas(contract)) {
        kinds.add(entry.kind);
        schemas += 1;
        const validate = ajv.compile(entry.schema as SchemaObj);
        const examples = (entry.schema as SchemaObj).examples;
        if (!Array.isArray(examples) || examples.length === 0) {
          throw new Error(`${label} ${entry.kind}: no example`);
        }
        for (const example of examples) {
          expect(
            validate(example),
            `${label} ${entry.kind}: ${JSON.stringify(validate.errors)}`,
          ).toBe(true);
        }
      }
    }
    expect(schemas).toBeGreaterThan(0);
    expect([...kinds].sort()).toEqual([
      "class",
      "hold",
      "infra",
      "outcome",
      "task",
    ]);
  });
});
