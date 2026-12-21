import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { duplicateHelperProblems } from "../../scripts/duplicate-helpers.js";
import { runLintGate } from "../../scripts/lint.js";
import { MANIFEST } from "../../scripts/plugin-manifest.js";
import { promptProblems } from "../../scripts/prompt-lint.js";
import { makeTmp } from "../helpers/tmp.js";
import { stubTools } from "./lint-helpers.js";

const PACKAGE = path.join(import.meta.dir, "..", "..");
const LINT_GATE = path.join(PACKAGE, "scripts", "lint.ts");

let root: string;

function write(relative: string, text: string): string {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function runLint(): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [LINT_GATE, root], { encoding: "utf8" });
}

function lintInProcess(): { status: number; output: string } {
  const result = runLintGate(root);
  return { status: result.code, output: result.output };
}

const SHARED_PARAGRAPH =
  "All tasks must run the verification gates before requesting review and ensure the working tree remains buildable.";

function reference(...names: string[]): void {
  write(
    "test/refs.test.ts",
    names.map((name) => `library.render("${name}");`).join("\n"),
  );
}

beforeEach(() => {
  root = makeTmp("prompt-lint-test-");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("prompt lint checks", () => {
  it("reports a fragment no template, config, source or test references", () => {
    write("prompts/role.md", "A role prompt with prose of its own.\n");
    write("prompts/orphan.md", "This fragment is never referenced.\n");
    reference("role");

    expect(promptProblems(root)).toEqual([
      'prompt lint: orphan fragment "orphan" is not referenced by any prompt, config, src, or test',
    ]);
  });

  it("counts a fragment referenced only by a test as used", () => {
    write("prompts/role.md", "A role prompt with prose of its own.\n");
    reference("role");

    expect(promptProblems(root)).toEqual([]);
  });

  it("reports the same paragraph copied across two fragments", () => {
    write("prompts/alpha.md", `## Work\n\n${SHARED_PARAGRAPH}\n`);
    write("prompts/beta.md", `## Instructions\n\n${SHARED_PARAGRAPH}\n`);
    reference("alpha", "beta");

    const problems = promptProblems(root).filter((problem) =>
      problem.startsWith("prompt lint:"),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("duplicated paragraph across");
    expect(problems[0]).toContain("alpha.md");
    expect(problems[0]).toContain("beta.md");
  });

  it("does not report one fragment repeating its own paragraph", () => {
    write(
      "prompts/alpha.md",
      `## Part 1\n\n${SHARED_PARAGRAPH}\n\n## Part 2\n\n${SHARED_PARAGRAPH}\n`,
    );
    reference("alpha");

    expect(
      promptProblems(root).filter((problem) =>
        problem.startsWith("prompt lint:"),
      ),
    ).toEqual([]);
  });
});
describe("prompt lint includes", () => {
  it("keeps an include behind a runtime condition alive", () => {
    write(
      "prompts/top/initial/role.md",
      "{% if last_call == \"true\" %}{% include 'conditional' %}{% endif %}\n",
    );
    write("prompts/include/conditional.md", "Only the last call reads this.\n");
    reference("role");

    expect(promptProblems(root)).toEqual([]);
  });

  it("keeps the reviewer's computed author partials alive", () => {
    write(
      "prompts/top/initial/reviewer.md",
      '{% include "author/{{ author }}/body" %}\n',
    );
    write("prompts/include/author/implementer/body.md", "The author's body.\n");
    reference("reviewer");

    expect(promptProblems(root)).toEqual([]);
  });

  it("flags a dead literal include in either turn-map layer", () => {
    write(
      "prompts/top/messages/turn-map-instruction.md",
      "{% include 'missing-instruction-part' %}\n",
    );
    write(
      "prompts/top/messages/turn-map.md",
      "{% include 'missing-map-part' %}\n",
    );

    expect(promptProblems(root)).toEqual([
      'prompt lint: top/messages/turn-map-instruction.md includes "include/missing-instruction-part" which names no fragment',
      'prompt lint: top/messages/turn-map.md includes "include/missing-map-part" which names no fragment',
    ]);
  });

  it("reports a dead include reached through another partial", () => {
    write("prompts/top/initial/role.md", "{% include 'part' %}\n");
    write("prompts/include/part.md", "{% include 'missing' %}\n");
    reference("role");

    expect(promptProblems(root)).toEqual([
      'prompt lint: include/part.md includes "include/missing" which names no fragment',
    ]);
  });

  it("flags fragments only a narrowed computed pattern would keep alive", () => {
    write(
      "prompts/top/initial/architect.md",
      "{% include 'author/architect/body' %}\n",
    );
    write(
      "prompts/include/author/architect/body.md",
      '{% include "project-type/{{ project_type }}" %}\n',
    );
    write("prompts/include/architect/scope.md", "The scope variant prompt.\n");
    write(
      "prompts/include/project-type/software.md",
      "The software variant prompt.\n",
    );
    write(
      "prompts/top/initial/reviewer.md",
      '{% include "author/{{author}}/review" %}\n{% include "author/{{author}}/body" %}\n',
    );
    write(
      "prompts/include/author/implementer/body.md",
      "The implementer's body.\n",
    );
    write(
      "prompts/include/author/implementer/review.md",
      "The implementer review prompt.\n",
    );
    write(
      "prompts/include/author/implementer/review-last-call.md",
      "The last-call review prompt.\n",
    );
    reference("architect", "reviewer");

    const orphans = promptProblems(root).filter((problem) =>
      problem.includes("orphan fragment"),
    );
    expect(orphans).toContain(
      'prompt lint: orphan fragment "include/architect/scope" is not referenced by any prompt, config, src, or test',
    );
    expect(orphans).toContain(
      'prompt lint: orphan fragment "include/author/implementer/review-last-call" is not referenced by any prompt, config, src, or test',
    );
  });
});

describe("prompt lint liveness", () => {
  it("keeps a fragment referenced by a config alive", () => {
    write("config/process.yaml", "prompt: role\n");
    write("prompts/role.md", "A role prompt with prose of its own.\n");

    expect(promptProblems(root)).toEqual([]);
  });

  it("reports an orphan fragment and the helper it alone includes", () => {
    write("prompts/dead.md", "{% include 'helper' %}\n");
    write("prompts/include/helper.md", "Only the dead fragment reads this.\n");

    expect(promptProblems(root)).toEqual([
      'prompt lint: orphan fragment "dead" is not referenced by any prompt, config, src, or test',
      'prompt lint: orphan fragment "include/helper" is not referenced by any prompt, config, src, or test',
    ]);
  });

  it("reports a prompt include naming no field file", () => {
    write(
      "prompts/top/initial/role.md",
      "{% include 'fields/outcome/notAField' %}\n",
    );

    expect(promptProblems(root)).toContain(
      'prompt lint: top/initial/role.md includes "include/fields/outcome/notAField" which names no fragment',
    );
  });

  it("keeps a helper included only by a field file alive", () => {
    write("prompts/top/initial/role.md", "A role prompt with its own prose.\n");
    write(
      "prompts/include/fields/outcome/concerns.md",
      "{% include 'rules/field-helper' %}\n",
    );
    write(
      "prompts/include/rules/field-helper.md",
      "Helper prose used only by a field description.\n",
    );

    expect(promptProblems(root)).toEqual([]);
  });

  it("reports a field addendum with no base field file", () => {
    write("prompts/include/fields/task/ghost.addendum.md", "No base field.\n");

    expect(promptProblems(root)).toContain(
      'prompt lint: orphan addendum "prompts/include/fields/task/ghost.addendum.md" has no base template "include/fields/task/ghost" in any layer',
    );
  });

  it("accepts a field addendum without a prompt caller", () => {
    write("prompts/include/fields/task/slug.md", "Field description.\n");
    write("prompts/include/fields/task/slug.addendum.md", "Field addendum.\n");

    expect(promptProblems(root)).toEqual([]);
  });

  it("reports a field template with more than one addendum marker", () => {
    write(
      "prompts/include/fields/task/slug.md",
      "First {% addendum %} then {%- addendum -%} again.\n",
    );

    expect(promptProblems(root)).toContain(
      "prompt lint: prompts/include/fields/task/slug.md has 2 {% addendum %} markers; a template may place its addenda at most once",
    );
  });
});

describe("prompt lint similarity", () => {
  it("reports paragraphs that differ by a single word as duplicated", () => {
    write(
      "prompts/alpha.md",
      "## Work\n\nAll tasks must run the verification gates before requesting review and ensure the working tree remains buildable.\n",
    );
    write(
      "prompts/beta.md",
      "## Instructions\n\nAll tasks should run the verification gates before requesting review and ensure the working tree remains buildable.\n",
    );
    reference("alpha", "beta");

    const problems = promptProblems(root).filter((problem) =>
      problem.startsWith("prompt lint:"),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("duplicated paragraph across");
    expect(problems[0]).toContain("alpha.md");
    expect(problems[0]).toContain("beta.md");
  });
});

describe("duplicate helper check", () => {
  const HELPER = `export function copied(value: number): number {
  const first = value + 1;
  const second = first * 2;
  const third = second + value;
  const fourth = third * 2;
  const fifth = fourth + first;
  return first + second + third + fourth + fifth;
}`;

  it("reports the same helper body in two source files", () => {
    write("src/alpha.ts", `${HELPER}\n`);
    write("src/beta.ts", `${HELPER}\n`);

    const problems = duplicateHelperProblems(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('duplicated helper "copied"');
    expect(problems[0]).toContain("src/alpha.ts");
    expect(problems[0]).toContain("src/beta.ts");
  });

  it("reports the same helper name when the bodies differ", () => {
    write(
      "src/alpha.ts",
      "export const copied = (value: number): number => value + 1;\n",
    );
    write(
      "src/beta.ts",
      "export const copied = (value: string): string => value.trim();\n",
    );

    const problems = duplicateHelperProblems(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('duplicated helper name "copied"');
    expect(problems[0]).toContain("src/alpha.ts");
    expect(problems[0]).toContain("src/beta.ts");
  });

  it("does not report a script entry point", () => {
    write("scripts/alpha.ts", "function main(): number {\n  return 0;\n}\n");
    write("scripts/beta.ts", "function main(): number {\n  return 1;\n}\n");

    expect(duplicateHelperProblems(root)).toEqual([]);
  });

  it("leaves distinct helpers alone", () => {
    write(
      "src/alpha.ts",
      "export function alpha(value: number): number {\n  return value + 1;\n}\n",
    );
    write(
      "src/beta.ts",
      "export function beta(value: number): number {\n  return value * 2;\n}\n",
    );

    expect(duplicateHelperProblems(root)).toEqual([]);
  });

  it("reports the same helper body across test files", () => {
    write("test/alpha.test.ts", `${HELPER}\n`);
    write("test/beta.test.ts", `${HELPER}\n`);

    const problems = duplicateHelperProblems(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('duplicated helper "copied"');
    expect(problems[0]).toContain("test/alpha.test.ts");
    expect(problems[0]).toContain("test/beta.test.ts");
  });

  it("reports a body copied between shipped code and a test", () => {
    write("src/alpha.ts", `${HELPER}\n`);
    write("test/alpha.test.ts", `${HELPER}\n`);

    const problems = duplicateHelperProblems(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('duplicated helper "copied"');
    expect(problems[0]).toContain("src/alpha.ts");
    expect(problems[0]).toContain("test/alpha.test.ts");
  });

  it("leaves a helper name shared across test files alone", () => {
    write(
      "test/alpha.test.ts",
      "export const copied = (value: number): number => value + 1;\n",
    );
    write(
      "test/beta.test.ts",
      "export const copied = (value: string): string => value.trim();\n",
    );

    expect(duplicateHelperProblems(root)).toEqual([]);
  });

  it("leaves a helper name shared between shipped code and a test alone", () => {
    write(
      "src/alpha.ts",
      "export const copied = (value: number): number => value + 1;\n",
    );
    write(
      "test/alpha.test.ts",
      "export const copied = (value: string): string => value.trim();\n",
    );

    expect(duplicateHelperProblems(root)).toEqual([]);
  });

  it("excuses an allowlisted duplicate and rejects a stale entry", () => {
    write("test/alpha.test.ts", `${HELPER}\n`);
    write("test/beta.test.ts", `${HELPER}\n`);
    const [problem] = duplicateHelperProblems(root);
    expect(problem).toContain("(same body)");

    write("config/duplicate-helpers-allowlist.json", JSON.stringify([problem]));
    expect(duplicateHelperProblems(root, 1)).toEqual([]);

    fs.rmSync(path.join(root, "test/beta.test.ts"));
    const stale = duplicateHelperProblems(root, 1);
    expect(stale).toHaveLength(1);
    expect(stale[0]).toContain("stale entry");
    expect(stale[0]).toContain("duplicate-helpers-allowlist.json");
  });

  it("fails when the allowlist grows past its ceiling", () => {
    const entries = Array.from(
      { length: 1000 },
      (_, index) =>
        `code lint: duplicated helper "h${index}" in a and b (same body)`,
    );
    write("config/duplicate-helpers-allowlist.json", JSON.stringify(entries));
    const ceilingProblems = duplicateHelperProblems(root).filter((problem) =>
      problem.includes("ceiling"),
    );
    expect(ceilingProblems).toHaveLength(1);
    expect(ceilingProblems[0]).toContain("1000 entries");
  });
});

describe("lint gate", () => {
  it("fails on an orphan fragment and a duplicated paragraph", () => {
    stubTools(root);
    write("prompts/alpha.md", `## Work\n\n${SHARED_PARAGRAPH}\n`);
    write("prompts/beta.md", `## Instructions\n\n${SHARED_PARAGRAPH}\n`);
    write("prompts/orphan.md", "This fragment is never referenced.\n");
    reference("alpha", "beta");

    const result = runLint();
    const output = `${result.stdout}${result.stderr}`;

    expect(result.status).toBe(1);
    expect(output).toContain('orphan fragment "orphan"');
    expect(output).toContain("duplicated paragraph across");
    expect(output).toContain("alpha.md");
    expect(output).toContain("beta.md");
  });

  it("fails on a helper name two source files both define", () => {
    stubTools(root);
    write(
      MANIFEST,
      JSON.stringify({ name: "demo-plugin", skills: "./skills/" }),
    );
    write(
      "skills/run-factory/SKILL.md",
      "---\nname: run-factory\ndescription: Run it.\n---\n",
    );
    write(
      "src/alpha.ts",
      "export function copied(value: number): number {\n  return value + 1;\n}\n",
    );
    write(
      "src/beta.ts",
      "export function copied(value: number): number {\n  return value - 1;\n}\n",
    );

    const result = lintInProcess();
    const output = result.output;

    expect(result.status).toBe(1);
    expect(output).toContain('duplicated helper name "copied"');
    expect(output).toContain("src/alpha.ts");
    expect(output).toContain("src/beta.ts");
  });

  it("passes when the prompt inventory and the source are clean", () => {
    stubTools(root);
    write(
      MANIFEST,
      JSON.stringify({ name: "demo-plugin", skills: "./skills/" }),
    );
    write(
      "skills/run-factory/SKILL.md",
      "---\nname: run-factory\ndescription: Run it.\n---\n",
    );
    write(
      "prompts/top/initial/role.md",
      "{% if last_call == \"true\" %}{% include 'conditional' %}{% endif %}\n",
    );
    write("prompts/include/conditional.md", "Only the last call reads this.\n");
    reference("role");

    const result = lintInProcess();
    expect(result.status).toBe(0);
    expect(result.output).toBe("");
  }, 20_000);
});
