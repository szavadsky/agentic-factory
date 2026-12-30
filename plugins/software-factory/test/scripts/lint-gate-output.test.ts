import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { assembleLintGate, runLintGate } from "../../scripts/lint.js";
import { MANIFEST } from "../../scripts/plugin-manifest.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { GATE_OUTPUT_CAP } from "../../src/kernel/gates.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";
import { stubTools } from "./lint-helpers.js";

describe("lint gate tool output", () => {
  let root: string;

  function writeFixture(file: string, text: string): void {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }

  beforeEach(() => {
    root = makeTmp("lint-gate-output-");
  });

  afterEach(() => {
    removeTreeSync(root);
  });

  it("does not crash on tool output past the spawn buffer", () => {
    writeFixture(
      MANIFEST,
      JSON.stringify({ name: "fixture-plugin", skills: "./skills/" }),
    );
    writeFixture(
      "skills/run/SKILL.md",
      "---\nname: run\ndescription: Run it.\n---\n",
    );
    stubTools(root);
    writeStubExecutable(
      path.join(root, "node_modules", ".bin"),
      "biome",
      `process.stdout.write("x".repeat(2 * 1024 * 1024));`,
    );
    const result = runLintGate(root);
    expect(result.code).toBe(0);
    expect(result.output.length).toBeGreaterThan(2 * 1024 * 1024);
  });

  it("reports each pass as it starts without entering the verdict output", () => {
    writeFixture(
      MANIFEST,
      JSON.stringify({ name: "fixture-plugin", skills: "./skills/" }),
    );
    writeFixture(
      "skills/run/SKILL.md",
      "---\nname: run\ndescription: Run it.\n---\n",
    );
    stubTools(root);
    const progress: string[] = [];
    const result = runLintGate(root, (label) => {
      progress.push(label);
    });
    expect(progress).toEqual([
      "checks",
      "biome report",
      "biome errors",
      "knip",
    ]);
    expect(result.code).toBe(0);
    expect(result.output).not.toContain("biome report");
  });

  it("does not announce knip when a biome pass reds first", () => {
    writeFixture(
      MANIFEST,
      JSON.stringify({ name: "fixture-plugin", skills: "./skills/" }),
    );
    writeFixture(
      "skills/run/SKILL.md",
      "---\nname: run\ndescription: Run it.\n---\n",
    );
    stubTools(root);
    writeStubExecutable(
      path.join(root, "node_modules", ".bin"),
      "biome",
      `process.exit(1);`,
    );
    const progress: string[] = [];
    const result = runLintGate(root, (label) => {
      progress.push(label);
    });
    expect(progress).toEqual(["checks", "biome report", "biome errors"]);
    expect(result.code).not.toBe(0);
  });
});

describe("lint gate order", () => {
  /**
   * The shape the merge-checks log showed: a report whose diagnostics cap
   * prints warnings only, and a separate error-only pass that prints the error.
   */
  function writeOrderFixture(root: string): void {
    const bin = path.join(root, "node_modules", ".bin");
    writeStubExecutable(
      bin,
      "biome",
      [
        "const args = process.argv.slice(2);",
        'if (args.includes("--diagnostic-level=error")) {',
        '  console.log("a000.ts:1:17 lint/complexity/noExcessiveCognitiveComplexity");',
        "  process.exit(1);",
        "}",
        'console.log("a001.ts:2:3 lint/style/useConst");',
        "process.exit(1);",
      ].join("\n"),
    );
  }

  it("prints the error-only pass after the report, so a capped tail can hold it", () => {
    const root = makeTmp("lint-order-");
    try {
      writeOrderFixture(root);

      const result = runLintGate(root);

      expect(result.code).toBe(1);
      expect(result.output).toContain("useConst");
      expect(
        result.output.lastIndexOf("noExcessiveCognitiveComplexity"),
      ).toBeGreaterThan(result.output.lastIndexOf("useConst"));
      expect(result.output.slice(-GATE_OUTPUT_CAP)).toContain(
        "noExcessiveCognitiveComplexity",
      );
    } finally {
      removeTreeSync(root);
    }
  });
});

describe("lint gate record", () => {
  const toolLine = `${"w".repeat(GATE_OUTPUT_CAP + 1)}\n`;
  const problem =
    'code lint: duplicated helper "split" in src/a.ts and src/b.ts (same body)';

  function record(knip: number | null) {
    const red = knip === null;
    return assembleLintGate({
      report: red ? 1 : 0,
      errors: red ? 1 : 0,
      knip,
      toolOutput: [toolLine],
      problems: [problem],
    });
  }
  for (const [via, knip] of [
    ["a red report", null],
    ["knip", 0],
  ] as const) {
    it(`keeps a custom problem in the capped tail on ${via}`, () => {
      const result = record(knip);
      expect(result.code).toBe(1);
      expect(result.output.slice(-GATE_OUTPUT_CAP)).toContain(problem);
    });
  }
});
