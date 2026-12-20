import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { promptProblems } from "../../scripts/prompt-lint.js";
import { makeTmp } from "../helpers/tmp.js";

let root: string;

beforeEach(() => {
  root = makeTmp("prompt-self-improve-lint-test-");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const SHARED_PARAGRAPH =
  "All tasks must run the verification gates before requesting review and ensure the working tree remains buildable.";

function writeUnder(base: string, relative: string, text: string): void {
  const file = path.join(base, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function layout(withSharedPartials = true): { fac: string; sib: string } {
  const fac = path.join(root, "plugins", "software-factory");
  const sib = path.join(root, "plugins", "self-improve");
  writeUnder(fac, "prompts/top/initial/role.md", "Factory role.\n");
  writeUnder(fac, "src/x.ts", 'const role = "role";\n');
  if (withSharedPartials) {
    writeUnder(
      sib,
      "prompts/include/rules/goal-directory.md",
      "Shared goal directory rule.\n",
    );
    writeUnder(
      sib,
      "prompts/include/review/output.md",
      "Shared review output rule.\n",
    );
  }
  return { fac, sib };
}

function assessRun(body: string): string {
  return `{% include 'rules/goal-directory' %}\n\n${body}\n\n## Rules\n\n- Fine.\n\n## This turn\n\n- plan: \`{{a}}\`\n`;
}

function statusReview(body: string): string {
  return `{% include 'rules/goal-directory' %}\n{% include 'review/output' %}\n\n${body}\n\n## Rules\n\n- Fine.\n\n## This turn\n\n- plan: \`{{b}}\`\n`;
}

describe("prompt lint sibling self-improve coverage", () => {
  it("flags a sibling fragment repeating the shared goal-directory sentence", () => {
    const { fac, sib } = layout();
    writeUnder(
      sib,
      "prompts/top/initial/assess-run.md",
      "You assess.\n\n## Sources\n\n- The goal directory is the directory holding the intent at X.\n\n## Rules\n\n- Fine.\n\n## This turn\n\n- plan: `{{a}}`\n",
    );
    writeUnder(sib, "config/process.yaml", "prompt: assess-run\n");

    const problems = promptProblems(fac);
    expect(problems).toContain(
      "prompt structure: top/initial/assess-run does not include the shared include/rules/goal-directory",
    );
    expect(
      problems.some((problem) =>
        problem.includes("repeats the shared goal-directory sentence"),
      ),
    ).toBe(true);
  });

  it("flags a sibling review repeating a shared review-output line", () => {
    const { fac, sib } = layout();
    writeUnder(
      sib,
      "prompts/top/initial/status-review.md",
      "{% include 'rules/goal-directory' %}\n\n## Produce\n\n- With no findings, `## Findings` holds `none` and `## Checked` lists what held.\n\n## Rules\n\n- Fine.\n\n## This turn\n\n- plan: `{{b}}`\n",
    );
    writeUnder(sib, "config/process.yaml", "prompt: status-review\n");

    const problems = promptProblems(fac);
    expect(problems).toContain(
      "prompt structure: top/initial/status-review does not include the shared include/review/output",
    );
    expect(
      problems.some((problem) =>
        problem.includes("repeats a shared review-output line"),
      ),
    ).toBe(true);
  });

  it("flags a duplicated paragraph across two sibling files", () => {
    const { fac, sib } = layout();
    writeUnder(
      sib,
      "prompts/top/initial/assess-run.md",
      assessRun(`## Work\n\n${SHARED_PARAGRAPH}`),
    );
    writeUnder(
      sib,
      "prompts/top/initial/status-review.md",
      statusReview(`## Work\n\n${SHARED_PARAGRAPH}`),
    );
    writeUnder(
      sib,
      "config/process.yaml",
      "prompt: assess-run\nprompt: status-review\n",
    );

    const problems = promptProblems(fac).filter((problem) =>
      problem.startsWith("prompt lint:"),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("duplicated paragraph across");
    expect(problems[0]).toContain("assess-run.md");
    expect(problems[0]).toContain("status-review.md");
  });

  it("does not flag identical turn blocks across sibling files", () => {
    const { fac, sib } = layout();
    const turn =
      "## This turn\n\n- turn: `{{turn}}`\n- iteration: `{{iteration}}`\n- plan: `{{plan_path}}` (read-only for you; the architect edits it)\n";
    writeUnder(
      sib,
      "prompts/top/initial/assess-run.md",
      `{% include 'rules/goal-directory' %}\n\nAlpha prose distinct enough for the first test file.\n\n## Rules\n\n- Fine.\n\n${turn}`,
    );
    writeUnder(
      sib,
      "prompts/top/initial/status-review.md",
      `{% include 'rules/goal-directory' %}\n{% include 'review/output' %}\n\nBeta prose distinct enough for the second test file.\n\n## Rules\n\n- Fine.\n\n${turn}`,
    );
    writeUnder(
      sib,
      "config/process.yaml",
      "prompt: assess-run\nprompt: status-review\n",
    );

    expect(promptProblems(fac)).toEqual([]);
  });

  it("does not flag a paragraph shared between factory and sibling prompts", () => {
    const { fac, sib } = layout();
    writeUnder(
      fac,
      "prompts/top/initial/role.md",
      `## Work\n\n${SHARED_PARAGRAPH}\n`,
    );
    writeUnder(
      sib,
      "prompts/top/initial/assess-run.md",
      assessRun(`## Work\n\n${SHARED_PARAGRAPH}`),
    );
    writeUnder(sib, "config/process.yaml", "prompt: assess-run\n");

    const problems = promptProblems(fac);
    expect(
      problems.filter((problem) => problem.includes("duplicated paragraph")),
    ).toEqual([]);
  });

  it("flags a sibling orphan fragment", () => {
    const { fac, sib } = layout();
    writeUnder(
      sib,
      "prompts/top/initial/assess-run.md",
      assessRun("Assess prose."),
    );
    writeUnder(
      sib,
      "prompts/orphan.md",
      "Never referenced sibling prose here.\n",
    );
    writeUnder(sib, "config/process.yaml", "prompt: assess-run\n");

    expect(promptProblems(fac)).toContain(
      'prompt lint: orphan fragment "orphan" is not referenced by any prompt, config, src, or test',
    );
  });

  it("flags a sibling role over its byte budget", () => {
    const { fac, sib } = layout();
    writeUnder(
      sib,
      "prompts/top/initial/assess-run.md",
      assessRun("x".repeat(5000)),
    );
    writeUnder(sib, "config/process.yaml", "prompt: assess-run\n");

    const problems = promptProblems(fac);
    expect(
      problems.some(
        (problem) =>
          problem.includes("assess-run is") &&
          problem.includes("over its 3493"),
      ),
    ).toBe(true);
  });

  it("flags sibling Rules restatements and the cut pack-render clause", () => {
    const { fac, sib } = layout();
    writeUnder(
      sib,
      "prompts/top/initial/assess-run.md",
      "{% include 'rules/goal-directory' %}\n\nAssess.\n\n## Rules\n\n- No recommendations about what to build, no plan edits, no code change.\n- Write the assessment file before you write the outcome; the script renders the pack from it after your turn.\n\n## This turn\n\n- plan: `{{a}}`\n",
    );
    writeUnder(
      sib,
      "prompts/top/initial/status-review.md",
      "{% include 'rules/goal-directory' %}\n{% include 'review/output' %}\n\nStatus.\n\n## Rules\n\n- No recommendations about what to build, no verdict on the plan.\n\n## This turn\n\n- plan: `{{b}}`\n",
    );
    writeUnder(
      sib,
      "config/process.yaml",
      "prompt: assess-run\nprompt: status-review\n",
    );

    const problems = promptProblems(fac);
    expect(problems).toContain(
      'prompt structure: top/initial/assess-run Rules restates "no plan edits" already in its intro',
    );
    expect(problems).toContain(
      'prompt structure: top/initial/assess-run Rules restates "no code change" already in its intro',
    );
    expect(problems).toContain(
      'prompt structure: top/initial/status-review Rules restates "no verdict on the plan" already in its intro',
    );
    expect(problems).toContain(
      "prompt structure: assess-run repeats the cut pack-render clause",
    );
  });

  it("passes on clean sibling files referenced by sibling config", () => {
    const { fac, sib } = layout();
    writeUnder(
      sib,
      "prompts/top/initial/assess-run.md",
      assessRun("Assess prose distinct."),
    );
    writeUnder(
      sib,
      "prompts/top/initial/status-review.md",
      statusReview("Status prose distinct."),
    );
    writeUnder(
      sib,
      "prompts/top/initial/codebase-review.md",
      `{% include 'rules/goal-directory' %}\n{% include 'review/output' %}\n\nCodebase prose distinct.\n\n## Rules\n\n- Fine.\n\n## This turn\n\n- plan: \`{{c}}\`\n`,
    );
    writeUnder(
      sib,
      "config/process.yaml",
      "prompt: assess-run\nprompt: status-review\nprompt: codebase-review\n",
    );

    expect(promptProblems(fac)).toEqual([]);
  });

  it("flags a rule restated across two sibling roles", () => {
    const { fac, sib } = layout();
    const rule =
      "You do not plan, you do not edit the plan, you change no code here.";
    writeUnder(
      sib,
      "prompts/top/initial/assess-run.md",
      `{% include 'rules/goal-directory' %}\n\n${rule}\n\n## This turn\n\n- plan: {{a}}\n`,
    );
    writeUnder(
      sib,
      "prompts/top/initial/status-review.md",
      `{% include 'rules/goal-directory' %}\n{% include 'review/output' %}\n\n${rule}\n\n## This turn\n\n- plan: {{b}}\n`,
    );
    writeUnder(
      sib,
      "config/process.yaml",
      "prompt: assess-run\nprompt: status-review\n",
    );

    expect(
      promptProblems(fac).some((problem) =>
        problem.includes("repeat one definition"),
      ),
    ).toBe(true);
  });

  it("ignores the sibling turn block when comparing definitions", () => {
    const { fac, sib } = layout();
    const turn =
      "- plan: `{{plan_path}}` (read-only for you; the architect edits it)";
    writeUnder(
      sib,
      "prompts/top/initial/assess-run.md",
      `{% include 'rules/goal-directory' %}\n\n## This turn\n\n${turn}\n`,
    );
    writeUnder(
      sib,
      "prompts/top/initial/status-review.md",
      `{% include 'rules/goal-directory' %}\n{% include 'review/output' %}\n\n## This turn\n\n${turn}\n`,
    );
    writeUnder(
      sib,
      "config/process.yaml",
      "prompt: assess-run\nprompt: status-review\n",
    );

    expect(
      promptProblems(fac).some((problem) =>
        problem.includes("repeat one definition"),
      ),
    ).toBe(false);
  });

  it("fails when sibling prompts are missing", () => {
    const { fac } = layout(false);
    expect(
      promptProblems(fac).some((problem) =>
        problem.includes("sibling prompts missing"),
      ),
    ).toBe(true);
  });

  it("flags a sibling provenance cue", () => {
    const { fac, sib } = layout();
    writeUnder(
      sib,
      "prompts/top/initial/assess-run.md",
      assessRun("The kernel runs these commands."),
    );
    writeUnder(sib, "config/process.yaml", "prompt: assess-run\n");
    expect(
      promptProblems(fac).some(
        (problem) =>
          problem.includes(
            "plugins/self-improve/prompts/top/initial/assess-run.md:3",
          ) && problem.includes("kernel runs"),
      ),
    ).toBe(true);
  });

  it("honours a sibling allowlist entry with a reason", () => {
    const { fac, sib } = layout();
    writeUnder(
      sib,
      "prompts/top/initial/assess-run.md",
      assessRun("The kernel runs these commands."),
    );
    writeUnder(sib, "config/process.yaml", "prompt: assess-run\n");
    writeUnder(
      fac,
      "config/prompt-provenance-allowlist.json",
      JSON.stringify(
        {
          "plugins/self-improve/prompts/top/initial/assess-run.md":
            "fixture: load-bearing for this test",
        },
        null,
        2,
      ),
    );
    expect(
      promptProblems(fac).filter((problem) =>
        problem.startsWith("prompt provenance lint:"),
      ),
    ).toEqual([]);
  });
});
