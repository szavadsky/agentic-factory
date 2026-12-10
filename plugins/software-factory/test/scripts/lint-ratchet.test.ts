import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { checkFileSize } from "../../scripts/check-file-size.js";
import { interfaceLintProblems } from "../../scripts/interface-lint.js";
import { assembleLintGate, runLintGate } from "../../scripts/lint.js";
import { MANIFEST } from "../../scripts/plugin-manifest.js";
import { hostOs } from "../../src/core/os/index.js";
import { GATE_OUTPUT_CAP } from "../../src/kernel/gates.js";
import { makeTmp } from "../helpers/tmp.js";

const PACKAGE = path.join(import.meta.dir, "..", "..");
const BIOME = path.join(PACKAGE, "node_modules", ".bin", "biome");
const BIOME_CONFIG = path.join(PACKAGE, "biome.json");

/** Writes each fixture file into a temp tree and lints the tree in one run. */
function lintTempTree(files: Record<string, string>): {
  status: number;
  output: string;
} {
  const dir = makeTmp("lint-ratchet-");
  try {
    fs.copyFileSync(BIOME_CONFIG, path.join(dir, "biome.json"));
    for (const [relPath, source] of Object.entries(files)) {
      const file = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, source);
    }
    const result = spawnSync(
      BIOME,
      ["lint", "--colors=off", "--vcs-enabled=false", "."],
      { cwd: dir, encoding: "utf8" },
    );
    return {
      status: result.status ?? 1,
      output: `${result.stdout}${result.stderr}`,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function sequentialIfs(count: number): string {
  const body = Array.from({ length: count }, () => "  if (x) console.log(x);");
  return [`export function complex(x: boolean) {`, ...body, "}"].join("\n");
}

function straightLines(lines: number): string {
  const body = Array.from({ length: lines }, () => "  console.log(x);");
  return [`export function long(x: boolean) {`, ...body, "}"].join("\n");
}

/** The diagnostic lines the lint run reports for one file. */
function fileDiagnostics(output: string, file: string): string[] {
  return output.split("\n").filter((line) => line.startsWith(`${file}:`));
}

/** One tree: at-limit files stay clean, only their over-limit twins are flagged. */
function expectThresholds(
  dir: string,
  lineLimit: number,
  complexityLimit: number,
): void {
  const long = path.join(dir, "long.ts");
  const complex = path.join(dir, "complex.ts");
  const okLong = path.join(dir, "ok-len.ts");
  const okComplex = path.join(dir, "ok-cplx.ts");
  const { status, output } = lintTempTree({
    [okLong]: straightLines(lineLimit),
    [okComplex]: sequentialIfs(complexityLimit),
    [long]: straightLines(lineLimit + 1),
    [complex]: sequentialIfs(complexityLimit + 1),
  });

  expect(status).not.toBe(0);
  const longLines = fileDiagnostics(output, long).join("\n");
  expect(longLines).toContain("noExcessiveLinesPerFunction");
  expect(longLines).not.toContain("noExcessiveCognitiveComplexity");
  const complexLines = fileDiagnostics(output, complex).join("\n");
  expect(complexLines).toContain("noExcessiveCognitiveComplexity");
  expect(complexLines).not.toContain("noExcessiveLinesPerFunction");
  expect(fileDiagnostics(output, okLong)).toEqual([]);
  expect(fileDiagnostics(output, okComplex)).toEqual([]);
}

describe("lint ratchet", () => {
  it("enforces source thresholds (120 lines, 20 complexity) in src and scripts", () => {
    for (const dir of ["src/nested", "scripts"]) {
      expectThresholds(dir, 120, 20);
    }
  });

  it("enforces test overrides (300 lines, 50 complexity) in test", () => {
    expectThresholds("test/nested", 300, 50);
  });
});

/** An implementation module the fixtures use; the check holds all of `src`. */
const SCOPED_DIR = "kernel/agent";

let root: string;

function writeFixture(file: string, text: string): void {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

function sizeErrors(): string {
  return checkFileSize(root).problems.join("\n");
}

function writeAllowlist(entries: Record<string, string>): void {
  fs.mkdirSync(path.join(root, "config"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "config", "file-size-allowlist.json"),
    JSON.stringify(entries),
  );
}

function writeLines(file: string, lines: number): void {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, "const x = 1;\n".repeat(lines));
}

describe("check-file-size", () => {
  beforeEach(() => {
    root = makeTmp("file-size-test-");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  registerCheckFileSizePart1();
});

describe("lint gate order", () => {
  /**
   * The shape the merge-checks log showed: a report whose diagnostics cap
   * prints warnings only, and a separate error-only pass that prints the error.
   */
  function writeOrderFixture(root: string): void {
    const bin = path.join(root, "node_modules", ".bin");
    fs.mkdirSync(bin, { recursive: true });
    const biome = path.join(bin, "biome");
    fs.writeFileSync(
      biome,
      [
        "#!/usr/bin/env bash",
        'case "$*" in',
        "  *--diagnostic-level=error*)",
        '    echo "a000.ts:1:17 lint/complexity/noExcessiveCognitiveComplexity"; exit 1 ;;',
        '  *) echo "a001.ts:2:3 lint/style/useConst"; exit 1 ;;',
        "esac",
      ].join("\n"),
    );
    fs.chmodSync(biome, 0o755);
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
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

function registerCheckFileSizePart1(): void {
  it("fails an over-limit file that is not allowlisted and names the file", () => {
    writeLines("src/big.ts", 501);
    writeAllowlist({});

    expect(sizeErrors()).toContain("src/big.ts: 501 lines");
  });

  it("passes when every over-limit file is allowlisted and a file at the limit is not", () => {
    writeLines("src/big.ts", 501);
    writeLines("src/fits.ts", 500);
    writeAllowlist({ "src/big.ts": "split-rest" });

    expect(sizeErrors()).toBe("");
  });

  it("fails a stale allowlist entry", () => {
    writeLines("src/fits.ts", 500);
    writeAllowlist({ "src/fits.ts": "split-rest" });

    expect(sizeErrors()).toContain(
      "src/fits.ts: allowlisted but not over 500 lines",
    );
  });

  it("fails an allowlist entry that names no split task", () => {
    writeLines("src/big.ts", 501);
    writeAllowlist({ "src/big.ts": "later" });

    expect(sizeErrors()).toContain('remover "later" is not a split-* task');
  });
}

describe("interface lint", () => {
  beforeEach(() => {
    root = makeTmp("interface-lint-");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("fails an exported type declared in an implementation module", () => {
    writeFixture(
      `src/${SCOPED_DIR}/run.ts`,
      [
        'const id = "x";',
        "export interface Handle {",
        "  id: string;",
        "}",
        "export type Runner = () => void;",
        "",
      ].join("\n"),
    );

    expect(interfaceLintProblems(root)).toEqual([
      `interface lint: src/${SCOPED_DIR}/run.ts:2 exports interface "Handle"; a type module carries the declaration`,
      `interface lint: src/${SCOPED_DIR}/run.ts:5 exports type "Runner"; a type module carries the declaration`,
    ]);
  });

  it("accepts the declarations in a type module and a re-export from the implementation module", () => {
    writeFixture(
      `src/${SCOPED_DIR}/types.ts`,
      [
        "export interface Handle {",
        "  id: string;",
        "}",
        "export type Runner = () => void;",
        "",
      ].join("\n"),
    );
    writeFixture(
      `src/${SCOPED_DIR}/run.ts`,
      'export type { Handle, Runner } from "./types.js";\n',
    );

    expect(interfaceLintProblems(root)).toEqual([]);
  });
});

describe("interface lint reach", () => {
  beforeEach(() => {
    root = makeTmp("interface-lint-reach-");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reaches a kernel direct file that no scope list would name", () => {
    // The rule covers all of `src`: a file at the kernel root is held too.
    writeFixture(
      "src/kernel/run.ts",
      ["export interface Handle {", "  id: string;", "}", ""].join("\n"),
    );

    expect(interfaceLintProblems(root)).toEqual([
      'interface lint: src/kernel/run.ts:1 exports interface "Handle"; a type module carries the declaration',
    ]);
  });

  it("covers core, cli and harness", () => {
    for (const dir of ["core", "cli", "harness"] as const) {
      writeFixture(
        `src/${dir}/run.ts`,
        ["export interface Handle {", "  id: string;", "}", ""].join("\n"),
      );
    }

    expect(interfaceLintProblems(root)).toEqual([
      'interface lint: src/cli/run.ts:1 exports interface "Handle"; a type module carries the declaration',
      'interface lint: src/core/run.ts:1 exports interface "Handle"; a type module carries the declaration',
      'interface lint: src/harness/run.ts:1 exports interface "Handle"; a type module carries the declaration',
    ]);
  });

  it("reaches every nested folder of the three, so none is excluded", () => {
    const dirs = ["cli", "core", "harness"].flatMap((dir) =>
      nestedDirs(path.join(PACKAGE, "src", dir)),
    );

    expect(dirs.length).toBeGreaterThan(0);
    for (const dir of dirs) {
      writeFixture(
        `src/${dir}/run.ts`,
        ["export interface Handle {", "  id: string;", "}", ""].join("\n"),
      );
    }

    expect(interfaceLintProblems(root)).toEqual(
      [...dirs]
        .sort()
        .map(
          (dir) =>
            `interface lint: src/${dir}/run.ts:1 exports interface "Handle"; a type module carries the declaration`,
        ),
    );
  });
});

/** Every directory below `dir`, `src`-relative, so a fixture follows the real tree. */
function nestedDirs(dir: string): string[] {
  const src = path.join(PACKAGE, "src");
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const child = path.join(dir, entry.name);
      return [
        hostOs().repoPath(path.relative(src, child)),
        ...nestedDirs(child),
      ];
    });
}

describe("interface lint across the kernel's direct files", () => {
  beforeEach(() => {
    root = makeTmp("interface-lint-direct-");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("holds every migrated kernel direct file, task side and the rest alike", () => {
    const files = [
      "src/kernel/flow-context-front.ts",
      "src/kernel/derive-task-facts.ts",
      "src/kernel/dispatch-state.ts",
      "src/kernel/next.ts",
      "src/kernel/gates-normalise.ts",
      "src/kernel/baseline.ts",
      "src/kernel/status.ts",
    ];
    for (const file of files) {
      writeFixture(
        file,
        ["export interface Handle {", "  id: string;", "}", ""].join("\n"),
      );
    }

    expect(interfaceLintProblems(root)).toEqual(
      [...files]
        .sort()
        .map(
          (file) =>
            `interface lint: ${file}:1 exports interface "Handle"; a type module carries the declaration`,
        ),
    );
  });

  it("leaves the types modules alone", () => {
    for (const file of [
      "src/kernel/baseline-types.ts",
      "src/kernel/flow-types.ts",
      "src/kernel/types/records.ts",
    ]) {
      writeFixture(
        file,
        ["export interface Handle {", "  id: string;", "}", ""].join("\n"),
      );
    }

    expect(interfaceLintProblems(root)).toEqual([]);
  });
});

describe("interface lint on the package", () => {
  beforeEach(() => {
    root = makeTmp("interface-lint-package-");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("holds every directory under src with no exclusion", () => {
    // A `types` directory is a type module, so it is the one path held clean.
    const files = nestedDirs(path.join(PACKAGE, "src"))
      .map((dir) => `src/${dir}/run.ts`)
      .filter((file) => !file.split("/").slice(1, -1).includes("types"));

    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      writeFixture(
        file,
        ["export interface Handle {", "  id: string;", "}", ""].join("\n"),
      );
    }

    expect(interfaceLintProblems(root)).toEqual(
      [...files]
        .sort()
        .map(
          (file) =>
            `interface lint: ${file}:1 exports interface "Handle"; a type module carries the declaration`,
        ),
    );
  });

  it("holds the whole of src clean", () => {
    expect(interfaceLintProblems(PACKAGE)).toEqual([]);
  }, 30_000);
});
/** Exit-0 biome and knip stand-ins and a sound manifest, so the gate reaches the interface check. */
function stubLintGate(): void {
  writeFixture(
    MANIFEST,
    JSON.stringify({ name: "fixture-plugin", skills: "./skills/" }),
  );
  writeFixture(
    "skills/run/SKILL.md",
    "---\nname: run\ndescription: Run it.\n---\n",
  );
  for (const tool of ["biome", "knip"]) {
    writeFixture(`node_modules/.bin/${tool}`, "#!/usr/bin/env bash\nexit 0\n");
    fs.chmodSync(path.join(root, "node_modules", ".bin", tool), 0o755);
  }
}

function lintGate(): { code: number; output: string } {
  return runLintGate(root);
}

describe("interface lint in the lint gate", () => {
  beforeEach(() => {
    root = makeTmp("interface-lint-gate-");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("passes a clean src and rejects a new exported type in it", () => {
    stubLintGate();
    expect(lintGate().code).toBe(0);

    writeFixture(
      `src/${SCOPED_DIR}/run.ts`,
      ["export interface Handle {", "  id: string;", "}", ""].join("\n"),
    );
    const result = lintGate();

    expect(result.code).toBe(1);
    expect(result.output).toContain(
      `interface lint: src/${SCOPED_DIR}/run.ts:1`,
    );
  }, 20_000);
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
