import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runLintGate } from "../../scripts/lint.js";
import { MANIFEST } from "../../scripts/plugin-manifest.js";
import { testPolicyProblems } from "../../scripts/test-policy-lint.js";
import { makeTmp } from "../helpers/tmp.js";

let root: string;

beforeEach(() => {
  root = makeTmp("factory-test-policy-lint-");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

const READS_SHIPPED_PROMPT = `
import fs from "node:fs";
import path from "node:path";
const PACKAGE_ROOT = path.resolve(import.meta.dir, "..");
const text = fs.readFileSync(path.join(PACKAGE_ROOT, "prompts", "architect.md"), "utf8");
`;

describe("testPolicyProblems", () => {
  it("flags a test reading shipped prompts, config or repo.yaml", () => {
    write("test/a.test.ts", READS_SHIPPED_PROMPT);
    write(
      "test/b.test.ts",
      'const f = path.join(import.meta.dir, "../config/process.yaml");\n',
    );
    write(
      "test/c.test.ts",
      'const f = path.join(REPO_ROOT, ".factory/repo.yaml");\n',
    );
    const problems = testPolicyProblems(root);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain("test/a.test.ts:5");
  });

  it("does not flag a test that builds its own fixture", () => {
    write(
      "test/own.test.ts",
      `const dir = makeTmp("x");
fs.writeFileSync(path.join(dir, "prompts", "x.md"), "hi");
fs.writeFileSync(path.join(dir, ".factory/repo.yaml"), "a: 1");
const f = path.join(import.meta.dir, "fixtures", "config.json");
`,
    );
    expect(testPolicyProblems(root)).toEqual([]);
  });

  it("does not flag a fixture path whose segment names an anchored identifier", () => {
    write(
      "test/own.test.ts",
      `const src = path.join(packageRoot, "src");
const tmp = makeTmp("x");
fs.writeFileSync(path.join(tmp, "config", "own.json"), "{}");
fs.writeFileSync(path.join(tmp, ".factory/prompts"), "x");
`,
    );
    expect(testPolicyProblems(root)).toEqual([]);
  });

  it("flags a dynamic import of a shipped config file", () => {
    write(
      "test/a.test.ts",
      'const table = await import("../config/process.yaml");\nexport { table };\n',
    );
    expect(testPolicyProblems(root)[0]).toContain("test/a.test.ts:1");
  });

  it("flags new URL of a shipped prompt rooted at import.meta.url", () => {
    write(
      "test/a.test.ts",
      'const text = fs.readFileSync(new URL("../prompts/architect.md", import.meta.url), "utf8");\n',
    );
    write(
      "test/b.test.ts",
      'const f = new URL("./fixtures/prompts/x.md", import.meta.url);\n',
    );
    const problems = testPolicyProblems(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("test/a.test.ts:1");
  });

  it("flags a static import of a shipped config file", () => {
    write(
      "test/a.test.ts",
      'import table from "../config/process.yaml";\nexport { table };\n',
    );
    expect(testPolicyProblems(root)[0]).toContain("test/a.test.ts:1");
  });

  it("flags a test that only schema-validates a shipped repo.yaml via treeFile", () => {
    write(
      "test/a.test.ts",
      `const file = treeFile(".factory/repo.yaml");
expect(validateRunConfig(parse(fs.readFileSync(file, "utf8")))).toEqual([]);
`,
    );
    expect(testPolicyProblems(root)[0]).toContain("test/a.test.ts:1");
  });

  it("follows one hop through a root identifier", () => {
    write(
      "test/a.test.ts",
      `const ROOT = path.resolve(import.meta.dir, "../..");
const md = path.join(ROOT, "prompts", "x.md");
`,
    );
    expect(testPolicyProblems(root)[0]).toContain("test/a.test.ts:2");
  });

  it("flags a shipped-root loader call and not one on a fixture or temp root", () => {
    write(
      "test/a.test.ts",
      `const prompts = loadPrompts(loadConfigs(packageRoot).process, packageRoot);
expect(prompts.render("pm-ladder", {})).toContain("PM");
`,
    );
    write(
      "test/b.test.ts",
      `const tmp = makeTmp("x");
const configs = loadConfigs(tmp);
const lib = loadPrompts(configs.process, tmp);
const renders = dryRunPrompts(configs, tmp);
const f = path.join(import.meta.dir, "fixtures", "prompts", "x.md");
`,
    );
    write(
      "test/c.test.ts",
      `const packageRoot = path.join(import.meta.dir, "fixtures", "pkg");
const configs = loadConfigs(packageRoot);
`,
    );
    const problems = testPolicyProblems(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("test/a.test.ts:1");
  });

  it.each([
    ["loadConfigs", "const configs = loadConfigs(packageRoot);\n"],
    [
      "loadPrompts",
      'const configs = loadConfigs(makeTmp("x"));\nconst lib = loadPrompts(configs.process, packageRoot);\n',
    ],
    [
      "dryRunPrompts",
      'const configs = loadConfigs(makeTmp("x"));\nconst renders = dryRunPrompts(configs, packageRoot);\n',
    ],
  ])("flags %s fed the shipped root on its own", (_name, source) => {
    write("test/a.test.ts", source);
    const problems = testPolicyProblems(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("test/a.test.ts:");
  });

  it("does not flag an import of source code under a config directory", () => {
    write(
      "test/a.test.ts",
      'import { loadConfigs } from "../src/kernel/config/load.js";\nexport { loadConfigs };\n',
    );
    expect(testPolicyProblems(root)).toEqual([]);
  });
});

describe("test policy in the lint gate", () => {
  beforeEach(() => {
    write(
      MANIFEST,
      JSON.stringify({ name: "fixture-plugin", skills: "./skills/" }),
    );
    write("skills/run/SKILL.md", "---\nname: run\ndescription: Run it.\n---\n");
    for (const tool of ["biome", "knip"]) {
      write(`node_modules/.bin/${tool}`, "#!/usr/bin/env bash\nexit 0\n");
      fs.chmodSync(path.join(root, "node_modules", ".bin", tool), 0o755);
    }
  });

  it("passes a clean tree and fails one with a test asserting shipped prompts", () => {
    expect(runLintGate(root).code).toBe(0);

    write("test/a.test.ts", READS_SHIPPED_PROMPT);
    const result = runLintGate(root);

    expect(result.code).toBe(1);
    expect(result.output).toContain("test policy lint: test/a.test.ts:");
  }, 20_000);
});
