import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { duplicateHelperProblems } from "../../scripts/duplicate-helpers.js";
import { duplicatePromptProblems } from "../../scripts/duplicate-prompts.js";
import { assembleLintGate, runLintGate } from "../../scripts/lint.js";
import { MANIFEST } from "../../scripts/plugin-manifest.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { GATE_OUTPUT_CAP } from "../../src/kernel/gates.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";
import { stubTools } from "./lint-helpers.js";

const REAL_BIOME = path.resolve(
  import.meta.dir,
  "..",
  "..",
  "node_modules",
  ".bin",
  "biome",
);

function writeRealBiomeShim(root: string): void {
  const bin = path.join(root, "node_modules", ".bin");
  writeStubExecutable(
    bin,
    "biome",
    [
      'import { spawnSync } from "node:child_process";',
      `const real = ${JSON.stringify(REAL_BIOME)};`,
      'const res = spawnSync(real, process.argv.slice(2), { stdio: "inherit" });',
      "if (res.error) throw res.error;",
      "process.exit(res.status ?? 1);",
    ].join("\n"),
  );
  writeStubExecutable(bin, "knip", "process.exit(0);");
}

function writeWarningBiomeConfig(root: string): void {
  writeTmpFile(
    root,
    "biome.json",
    JSON.stringify({
      linter: {
        enabled: true,
        rules: {
          preset: "none",
          correctness: {
            noUnusedVariables: "warn",
            useIsNan: "error",
          },
        },
      },
    }),
  );
}

describe("lint gate tool output", () => {
  let root: string;

  function writeFixture(file: string, text: string): void {
    writeTmpFile(root, file, text);
  }

  beforeEach(() => {
    root = makeTmp("lint-gate-output-");
  });

  afterEach(() => {
    removeTreeSync(root);
  });

  it("flags copied prose across wraps and layers, but not shared includes", () => {
    const words = Array.from({ length: 30 }, (_, i) => `word${i}`);
    const passage = words.join(" ");
    const dirs = [path.join(root, "prompts"), path.join(root, "overlay")];
    writeFixture("prompts/include/shared.md", passage);
    for (const role of ["a", "b"]) {
      writeFixture(
        `prompts/top/initial/${role}.md`,
        `Short shared instruction. {% include 'shared' %}\n${words.slice(1).join(" ")}`,
      );
    }
    expect(duplicatePromptProblems(dirs)).toEqual([]);
    writeFixture("overlay/b.addendum.md", `Lead: ${words.join("\r\n ")} End.`);
    const problems = duplicatePromptProblems(dirs);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("shared.md");
    expect(problems[0]).toContain("b.addendum.md");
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
    expect(result.output.length).toBe(2 * 1024 * 1024);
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
    expect(progress).toEqual(["checks", "biome", "knip"]);
    expect(result.code).toBe(0);
    expect(result.output).not.toContain("biome");
  });

  it("does not announce knip when biome reds first", () => {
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
    expect(progress).toEqual(["checks", "biome"]);
    expect(result.code).not.toBe(0);
  });
});

describe("lint gate single biome pass", () => {
  it("fails on a warning-level diagnostic", () => {
    const root = makeTmp("lint-warning-");
    try {
      writeRealBiomeShim(root);
      writeWarningBiomeConfig(root);
      writeTmpFile(
        root,
        "a.ts",
        "export function check() { const unused = 1; return 0; }\n",
      );

      const progress: string[] = [];
      const result = runLintGate(root, (label) => {
        progress.push(label);
      });

      expect(progress).toEqual(["checks", "biome"]);
      expect(result.code).toBe(1);
      expect(result.output).toContain("noUnusedVariables");
    } finally {
      removeTreeSync(root);
    }
  });

  it("keeps an error visible at the end of a long warning report", () => {
    const root = makeTmp("lint-order-");
    try {
      writeRealBiomeShim(root);
      writeWarningBiomeConfig(root);
      writeTmpFile(
        root,
        "a000.ts",
        "export function defect(x: number) { return x === NaN; }\n",
      );
      for (let i = 0; i < 30; i++) {
        writeTmpFile(
          root,
          `b${String(i).padStart(2, "0")}.ts`,
          `export function warn${i}() { const unused${i} = 1; return 0; }\n`,
        );
      }

      const progress: string[] = [];
      const result = runLintGate(root, (label) => {
        progress.push(label);
      });

      expect(progress).toEqual(["checks", "biome"]);
      expect(result.code).toBe(1);
      expect(result.output.length).toBeGreaterThan(GATE_OUTPUT_CAP);
      expect(result.output.match(/noUnusedVariables/g)?.length).toBe(30);
      expect(result.output.lastIndexOf("useIsNan")).toBeGreaterThan(
        result.output.lastIndexOf("noUnusedVariables"),
      );
      expect(result.output.slice(-GATE_OUTPUT_CAP)).toContain("useIsNan");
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
      biome: red ? 1 : 0,
      knip,
      toolOutput: [toolLine],
      problems: [problem],
    });
  }
  for (const [via, knip] of [
    ["a red biome pass", null],
    ["knip", 0],
  ] as const) {
    it(`keeps a custom problem in the capped tail on ${via}`, () => {
      const result = record(knip);
      expect(result.code).toBe(1);
      expect(result.output.slice(-GATE_OUTPUT_CAP)).toContain(problem);
    });
  }
});

describe("duplicate helpers", () => {
  it("parses shipped files once, reports name drift, and ignores any allowlist file", () => {
    const root = makeTmp("dup-helpers-");
    try {
      const sharedBody = [
        "export function helperA(input: string): string {",
        '  const trimmed = input.trim().replace(/\\s+/g, " ");',
        '  return trimmed.length > 0 ? trimmed.toLowerCase() : "fallback-value";',
        "}",
      ].join("\n");
      writeTmpFile(root, "src/a.ts", `${sharedBody}\n`);
      writeTmpFile(root, "test/b.ts", `${sharedBody}\n`);
      writeTmpFile(
        root,
        "scripts/c.ts",
        "export function helperA(): number { return 1; }\n",
      );
      writeTmpFile(
        root,
        "test/d.ts",
        "export function helperA(): number { return 2; }\n",
      );
      writeTmpFile(
        root,
        "config/duplicate-helpers-allowlist.json",
        JSON.stringify([
          'code lint: duplicated helper "helperA" in src/a.ts and test/b.ts (same body)',
        ]),
      );

      const reads = spyOn(fs, "readFileSync");
      let problems: string[];
      let srcAReads: number;
      try {
        problems = duplicateHelperProblems(root);
        srcAReads = reads.mock.calls.filter(
          ([file]) =>
            typeof file === "string" && file.endsWith(path.join("src", "a.ts")),
        ).length;
      } finally {
        reads.mockRestore();
      }

      expect(srcAReads).toBe(1);
      expect(problems).toEqual([
        'code lint: duplicated helper "helperA" in src/a.ts and test/b.ts (same body)',
        'code lint: duplicated helper name "helperA" in src/a.ts and scripts/c.ts (same name)',
      ]);
    } finally {
      removeTreeSync(root);
    }
  });
});
