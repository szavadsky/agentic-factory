import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runLintGate } from "../../scripts/lint.js";
import { MANIFEST } from "../../scripts/plugin-manifest.js";
import { testPolicyProblems } from "../../scripts/test-policy-lint.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";

let root: string;

beforeEach(() => {
  root = makeTmp("factory-test-policy-lint-");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const READS_SHIPPED_PROMPT = `
import fs from "node:fs";
import path from "node:path";
const PACKAGE_ROOT = path.resolve(import.meta.dir, "..");
const text = fs.readFileSync(path.join(PACKAGE_ROOT, "prompts", "architect.md"), "utf8");
`;

describe("testPolicyProblems", () => {
  it("flags a test reading shipped prompts, config or repo.yaml", () => {
    writeTmpFile(root, "test/a.test.ts", READS_SHIPPED_PROMPT);
    writeTmpFile(
      root,
      "test/b.test.ts",
      'const f = path.join(import.meta.dir, "../config/process.yaml");\n',
    );
    writeTmpFile(
      root,
      "test/c.test.ts",
      'const f = path.join(REPO_ROOT, ".factory/repo.yaml");\n',
    );
    const problems = testPolicyProblems(root);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain("test/a.test.ts:5");
  });

  it("does not flag a test that builds its own fixture", () => {
    writeTmpFile(
      root,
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
    writeTmpFile(
      root,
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
    writeTmpFile(
      root,
      "test/a.test.ts",
      'const table = await import("../config/process.yaml");\nexport { table };\n',
    );
    expect(testPolicyProblems(root)[0]).toContain("test/a.test.ts:1");
  });

  it("flags new URL of a shipped prompt rooted at import.meta.url", () => {
    writeTmpFile(
      root,
      "test/a.test.ts",
      'const text = fs.readFileSync(new URL("../prompts/top/initial/architect.md", import.meta.url), "utf8");\n',
    );
    writeTmpFile(
      root,
      "test/b.test.ts",
      'const f = new URL("./fixtures/prompts/x.md", import.meta.url);\n',
    );
    const problems = testPolicyProblems(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("test/a.test.ts:1");
  });

  it("flags a static import of a shipped config file", () => {
    writeTmpFile(
      root,
      "test/a.test.ts",
      'import table from "../config/process.yaml";\nexport { table };\n',
    );
    expect(testPolicyProblems(root)[0]).toContain("test/a.test.ts:1");
  });

  it("flags a test that only schema-validates a shipped repo.yaml via treeFile", () => {
    writeTmpFile(
      root,
      "test/a.test.ts",
      `const file = treeFile(".factory/repo.yaml");
expect(validateRunConfig(parse(fs.readFileSync(file, "utf8")))).toEqual([]);
`,
    );
    expect(testPolicyProblems(root)[0]).toContain("test/a.test.ts:1");
  });

  it("follows one hop through a root identifier", () => {
    writeTmpFile(
      root,
      "test/a.test.ts",
      `const ROOT = path.resolve(import.meta.dir, "../..");
const md = path.join(ROOT, "prompts", "x.md");
`,
    );
    expect(testPolicyProblems(root)[0]).toContain("test/a.test.ts:2");
  });

  it("flags a shipped-root loader call and not one on a fixture or temp root", () => {
    writeTmpFile(
      root,
      "test/a.test.ts",
      `const prompts = loadPrompts(loadConfigs(packageRoot).process, packageRoot);
expect(prompts.render("pm-ladder", {})).toContain("PM");
`,
    );
    writeTmpFile(
      root,
      "test/b.test.ts",
      `const tmp = makeTmp("x");
const configs = loadConfigs(tmp);
const lib = loadPrompts(configs.process, tmp);
const renders = dryRunPrompts(configs, tmp);
const f = path.join(import.meta.dir, "fixtures", "prompts", "x.md");
`,
    );
    writeTmpFile(
      root,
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
    ["loadProcessConfig", "const p = loadProcessConfig(packageRoot);\n"],
    ["loadRunConfig", "const r = loadRunConfig(packageRoot);\n"],
    [
      "loadPrompts",
      'const configs = loadConfigs(makeTmp("x"));\nconst lib = loadPrompts(configs.process, packageRoot);\n',
    ],
    [
      "dryRunPrompts",
      'const configs = loadConfigs(makeTmp("x"));\nconst renders = dryRunPrompts(configs, packageRoot);\n',
    ],
  ])("flags %s fed the shipped root on its own", (_name, source) => {
    writeTmpFile(root, "test/a.test.ts", source);
    const problems = testPolicyProblems(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("test/a.test.ts:");
  });

  it("flags a direct prompts/ directory read", () => {
    writeTmpFile(
      root,
      "test/a.test.ts",
      'const PROMPTS_DIR = path.join(import.meta.dir, "..", "prompts");\n',
    );
    expect(testPolicyProblems(root)[0]).toContain("test/a.test.ts:1");
  });

  it("flags direct skills/ file and directory reads", () => {
    writeTmpFile(
      root,
      "test/a.test.ts",
      'const f = path.resolve(import.meta.dir, "../skills/run-factory/optimization.md");\n',
    );
    writeTmpFile(
      root,
      "test/b.test.ts",
      'const d = path.resolve(import.meta.dir, "../skills/run-factory");\n',
    );
    const problems = testPolicyProblems(root);
    expect(problems).toHaveLength(2);
  });

  it("flags a treeFile read of the shipped workflow", () => {
    writeTmpFile(
      root,
      "test/a.test.ts",
      'const f = treeFile(".github/workflows/ci.yml");\n',
    );
    expect(testPolicyProblems(root)[0]).toContain("test/a.test.ts:1");
  });

  it("flags loaders on derived shipped paths", () => {
    writeTmpFile(
      root,
      "test/a.test.ts",
      'const configs = loadConfigs(path.join(PACKAGE_ROOT, "x"));\n',
    );
    writeTmpFile(
      root,
      "test/b.test.ts",
      'const run = loadRunConfig(treeFile("bootstrap/run/a.yaml"));\n',
    );
    writeTmpFile(
      root,
      "test/c.test.ts",
      `const ROOT = path.resolve(import.meta.dir, "../..");
loadConfigs(ROOT);
`,
    );
    const problems = testPolicyProblems(root);
    expect(problems).toHaveLength(3);
  });

  it("does not flag an import of source code under a config directory", () => {
    writeTmpFile(
      root,
      "test/a.test.ts",
      'import { loadConfigs } from "../src/kernel/config/load.js";\nexport { loadConfigs };\n',
    );
    expect(testPolicyProblems(root)).toEqual([]);
  });

  it("does not anchor member properties or object keys sharing an anchor name", () => {
    writeTmpFile(
      root,
      "test/a.test.ts",
      'const dir = treeFile("plugins/x");\n' +
        "const process = loadProcessConfig(repo.dir);\n" +
        "loadPrompts(process, repo.dir);\n",
    );
    writeTmpFile(
      root,
      "test/b.test.ts",
      'const dir = treeFile("plugins/x");\n' +
        'const options = { dir: "x" };\n' +
        "loadPrompts(options, tmp);\n",
    );
    expect(testPolicyProblems(root)).toEqual([]);
  });

  it("flags a shipped manifest read through an indirect PLUGIN_DIR constant", () => {
    writeTmpFile(
      root,
      "test/a.test.ts",
      "function pluginDir(): string {\n" +
        '  const dir = treeFile("plugins/self-improve");\n' +
        '  if (dir === undefined) throw new Error("x");\n' +
        "  return dir;\n" +
        "}\n" +
        "const PLUGIN_DIR = pluginDir();\n" +
        "const MANIFEST_FILE = path.join(PLUGIN_DIR, MANIFEST);\n",
    );
    const problems = testPolicyProblems(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("test/a.test.ts:7");
  });

  it("flags shipped skill reads through PLUGIN_DIR and SKILL_DIR", () => {
    writeTmpFile(
      root,
      "test/a.test.ts",
      'const SKILL_DIR = path.join(PLUGIN_DIR, "skills/run-self-improve");\n',
    );
    writeTmpFile(
      root,
      "test/b.test.ts",
      'const SKILL_FILE = path.join(SKILL_DIR, "SKILL.md");\n',
    );
    const problems = testPolicyProblems(root);
    expect(problems).toHaveLength(2);
  });

  it("flags a literal manifest path through PLUGIN_DIR but not a fixture root", () => {
    // Split so this file never names the harness; the seed still holds the full literal.
    const manifestLiteral = ".clau" + "de-plugin/plugin.json";
    writeTmpFile(
      root,
      "test/c.test.ts",
      `const f = path.join(PLUGIN_DIR, "${manifestLiteral}");\n`,
    );
    writeTmpFile(
      root,
      "test/d.test.ts",
      `const dir = makeTmp("x");\nconst f = path.join(dir, "${manifestLiteral}");\n`,
    );
    const problems = testPolicyProblems(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("test/c.test.ts:1");
  });

  it("flags pluginManifestProblems fed the shipped plugin root", () => {
    writeTmpFile(
      root,
      "test/a.test.ts",
      "const PLUGIN_DIR = pluginDir();\n" +
        "expect(pluginManifestProblems(PLUGIN_DIR)).toEqual([]);\n",
    );
    writeTmpFile(
      root,
      "test/b.test.ts",
      'const dir = makeTmp("x");\n' +
        "expect(pluginManifestProblems(dir)).toEqual([]);\n" +
        "const f = path.join(dir, MANIFEST);\n" +
        'const s = path.join(dir, "skills/run/SKILL.md");\n',
    );
    const problems = testPolicyProblems(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("test/a.test.ts:2");
  });
});

describe("testPolicyProblems scoping", () => {
  it("does not flag a dir shadowed in another function", () => {
    writeTmpFile(
      root,
      "test/a.test.ts",
      "function helper(): void {\n" +
        '  const dir = treeFile("plugins/x");\n' +
        '  const f = path.join(dir, "prompts", "x.md");\n' +
        "}\n",
    );
    writeTmpFile(
      root,
      "test/b.test.ts",
      "function pluginDir(): string {\n" +
        '  const dir = treeFile("plugins/self-improve");\n' +
        '  if (dir === undefined) throw new Error("x");\n' +
        "  return dir;\n" +
        "}\n" +
        "function helper(): void {\n" +
        '  const dir = makeTmp("x");\n' +
        '  const f = path.join(dir, "prompts", "x.md");\n' +
        "  const g = path.join(dir, MANIFEST);\n" +
        "}\n" +
        "function withParam(dir: string): void {\n" +
        '  const f = path.join(dir, "prompts", "x.md");\n' +
        "}\n",
    );
    const problems = testPolicyProblems(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("test/a.test.ts:3");
  });

  it("does not flag a shipped read through a declaration-bound fixture root", () => {
    writeTmpFile(
      root,
      "test/a.test.ts",
      'const FIXTURE_ROOT = path.join(PACKAGE_ROOT, "fixtures", "plugin");\n' +
        'const f = path.join(FIXTURE_ROOT, "prompts", "x.md");\n' +
        "const g = path.join(FIXTURE_ROOT, MANIFEST);\n" +
        "const configs = loadConfigs(FIXTURE_ROOT);\n",
    );
    writeTmpFile(
      root,
      "test/b.test.ts",
      'const ROOT = path.join(PACKAGE_ROOT, "x");\n' +
        'const f = path.join(ROOT, "prompts", "x.md");\n',
    );
    const problems = testPolicyProblems(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("test/b.test.ts:2");
  });
});

describe("test policy in the lint gate", () => {
  beforeEach(() => {
    writeTmpFile(
      root,
      MANIFEST,
      JSON.stringify({ name: "fixture-plugin", skills: "./skills/" }),
    );
    writeTmpFile(
      root,
      "skills/run/SKILL.md",
      "---\nname: run\ndescription: Run it.\n---\n",
    );
    for (const tool of ["biome", "knip"]) {
      writeTmpFile(
        root,
        `node_modules/.bin/${tool}`,
        "#!/usr/bin/env bash\nexit 0\n",
      );
      fs.chmodSync(path.join(root, "node_modules", ".bin", tool), 0o755);
    }
  });

  it("passes a clean tree and fails one with a test asserting shipped prompts", () => {
    expect(runLintGate(root).code).toBe(0);

    writeTmpFile(root, "test/a.test.ts", READS_SHIPPED_PROMPT);
    const result = runLintGate(root);

    expect(result.code).toBe(1);
    expect(result.output).toContain("test policy lint: test/a.test.ts:");
  }, 20_000);
});
