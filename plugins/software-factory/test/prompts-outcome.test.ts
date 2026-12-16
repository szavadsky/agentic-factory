import { describe, expect, it, setDefaultTimeout } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateFile } from "../src/cli/commands.js";
import { loadConfigs } from "../src/kernel/config.js";
import { FIXTURE_PROCESS_DEFAULT } from "./helpers/fixture-process.js";
import {
  expectationForStep,
  flowStepOutcomeContract,
  type OutcomeExpectation,
  processStepOutcomeContract,
} from "../src/kernel/outcome.js";
import { outcomeExampleVar } from "../src/kernel/outcome-example.js";
import { dryRunPrompts } from "../src/kernel/prompt-dry-run.js";
import { qaOutcomeSchema } from "../src/kernel/qa.js";
import { outcomeSchema } from "../src/kernel/types.js";
import {
  outcomeBlocks,
  writeExamplePrompts,
  writeRecordOutcome,
} from "./kernel/outcome-fixtures.js";
import { removeTree } from "./helpers/tmp.js";

const TEST_TIMEOUT_MS = 120_000;
if (process.platform === "win32") setDefaultTimeout(TEST_TIMEOUT_MS);

function schemaFor(expectation: OutcomeExpectation) {
  return expectation === "qa" ? qaOutcomeSchema : outcomeSchema;
}

describe("prompts: outcome repair examples", () => {
  it(
    "shows the owner's example in the repair and unfinished asks",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "prompts-repairs-"));
      const configs = loadConfigs(root, {
        processDefaultPath: FIXTURE_PROCESS_DEFAULT,
      });
      writeExamplePrompts(root, ["architect-repair", "unfinished-turn"]);
      const renders = new Map(
        dryRunPrompts(configs, root).map((render) => [
          render.name,
          render.text,
        ]),
      );
      try {
        const cases: [name: string, prompt: string, step: string][] = [
          ["architect-repair", "architect", "architect"],
          ["unfinished-turn", "implementer", "implement"],
        ];
        for (const [name, prompt, step] of cases) {
          const text = renders.get(name);
          expect(text, `dry-run has no render for ${name}`).toBeDefined();
          const contract = processStepOutcomeContract(step, configs.process);
          // The repair ask shows the same example as the first ask, not the
          // shared `any` example that drops the step's gated field.
          expect(text).toContain(
            outcomeExampleVar(
              prompt,
              contract.expectation,
              contract.schema,
              contract.extraFields,
            ),
          );
          const blocks = outcomeBlocks(text!);
          expect(blocks, `${name} examples`).toHaveLength(1);
          for (const [index, block] of blocks.entries()) {
            const file = writeRecordOutcome(
              root,
              `${name}-${index}`,
              step,
              block,
            );
            const result = await validateFile(file, {
              step,
              repo: root,
              processDefaultPath: FIXTURE_PROCESS_DEFAULT,
            });
            expect(result.findings, `${name} example ${index}`).toEqual([]);
          }
        }
      } finally {
        removeTree(root);
      }
    },
    TEST_TIMEOUT_MS,
  );
});

/** Prompts whose examples together carry every prose leaf in the schemas. */
const CASES: [
  prompt: string,
  expectation: OutcomeExpectation,
  extra: string[],
][] = [
  ["implementer", "any", ["changeSummary"]],
  ["reviewer", "review", ["upscope", "changeSummary"]],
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
      "changeSummary",
      "evidence",
      "finding",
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
