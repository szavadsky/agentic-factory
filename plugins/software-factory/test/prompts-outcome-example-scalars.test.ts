import { describe, expect, it } from "bun:test";
import { outcomeExampleVar } from "../src/kernel/outcome-example.js";
import type { OutcomeExpectation } from "../src/kernel/outcome.js";
import { qaOutcomeSchema } from "../src/kernel/qa.js";

/** Prompts whose examples together carry every prose leaf in the schemas. */
const CASES: [
  prompt: string,
  expectation: OutcomeExpectation,
  extra: string[],
][] = [
  ["implementer", "any", []],
  ["reviewer", "review", ["upscope"]],
  ["architect", "architect", []],
  ["pm", "any", []],
  ["plan-checker", "any", []],
  ["review-architect", "any", []],
  ["qa", "qa", []],
  ["pack-preparer", "any", []],
];

describe("prompts: outcome example scalars", () => {
  it("renders prose fields as block scalars so a colon cannot nest them", () => {
    const text = CASES.map(([prompt, expectation, extra]) =>
      outcomeExampleVar(
        prompt,
        expectation,
        expectation === "qa" ? qaOutcomeSchema : undefined,
        extra,
      ),
    ).join("\n");
    for (const field of [
      "answer",
      "evidence",
      "finding",
      "note",
      "planLine",
      "reason",
      "reply",
      "summary",
      "text",
    ]) {
      expect(text, `${field} is not a block scalar`).toContain(`${field}: |-`);
    }
    // A sequence of prose renders each item as its own block scalar.
    expect(text).toMatch(/findings:\n\s+- \|-/);
    // Enums, slugs and ids stay plain: the block style is for prose only.
    for (const plain of [
      "status: done",
      "kind: debt",
      "calibration: architect",
      "verdict: approve",
      "upscope: no",
      "steer: s1",
      "dep: beta",
    ]) {
      expect(text, `${plain} is not plain`).toContain(plain);
    }
  });
});
