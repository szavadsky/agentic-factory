import { describe, expect, it } from "bun:test";
import type { PromptFragment } from "../../scripts/prompt-inventory.js";
import { promptVariants } from "../../scripts/prompt-inventory.js";
import { structureProblems } from "../../scripts/prompt-structure-lint.js";

function fragment(
  name: string,
  text: string,
  names: readonly string[],
): PromptFragment {
  const includes = [...text.matchAll(/include\s+'([^']+)'/g)]
    .map((m) => m[1]!)
    .filter((include) => !include.includes("{{"))
    .map((include) =>
      names.includes(include) ? include : `include/${include}`,
    );
  return {
    name,
    file: `${name}.md`,
    text,
    includes,
    variants: promptVariants(text, names),
  };
}

function problems(
  files: Record<string, string>,
  budgets: Record<string, number> = {},
): string[] {
  const names = Object.keys(files);
  const fragments = Object.entries(files).map(([name, text]) =>
    fragment(name, text, names),
  );
  return structureProblems({ fragments }, budgets);
}

const TURN = "## This turn\n\n- plan: `{{ plan_path }}`\n";
const ROLE_BUDGET = { role: 10_000 };

describe("role heading structure", () => {
  it("accepts one H1, ordered levels and the turn block last", () => {
    expect(
      problems({ role: `# Role\n## Work\n### Detail\n${TURN}` }, ROLE_BUDGET),
    ).toEqual([]);
  });

  it("flags a second H1 across an included fragment", () => {
    expect(
      problems(
        {
          role: `# Role\n{% include 'part' %}\n${TURN}`,
          part: "# Another\n",
        },
        ROLE_BUDGET,
      ),
    ).toEqual(["prompt structure: role has 2 H1 headings: # Role | # Another"]);
  });

  it("flags a skipped heading level", () => {
    expect(
      problems({ role: `# Role\n### Deep\n${TURN}` }, ROLE_BUDGET),
    ).toEqual([
      "prompt structure: role skips a heading level: H1 -> H3: ### Deep",
    ]);
  });

  it("flags a heading after the turn block", () => {
    expect(
      problems({ role: `# Role\n${TURN}\n## Late\n` }, ROLE_BUDGET),
    ).toContain(
      "prompt structure: role has headings after ## This turn: ## Late",
    );
  });

  it("flags prose after the turn block in the fragment that owns it", () => {
    const found = problems(
      {
        role: "# Role\n{% include 'turn' %}\n",
        turn: `${TURN}Stray prose here.\n`,
      },
      ROLE_BUDGET,
    );
    expect(found).toEqual([
      "prompt structure: role has prose after ## This turn in turn.md: Stray prose here.",
    ]);
  });

  it("ignores a headings-free template with no turn block", () => {
    expect(problems({ other: "# One\n# Two\n" })).toEqual([]);
  });
});

describe("role size ceilings", () => {
  it("flags a role over its byte budget, counting included fragments", () => {
    expect(
      problems(
        {
          role: `# Role\n{% include 'part' %}\n${TURN}`,
          part: "x".repeat(200),
        },
        { role: 100 },
      ),
    ).toEqual([
      expect.stringMatching(
        /^prompt structure: role is \d+ bytes, over its 100$/,
      ),
    ]);
  });

  it("flags a turn-bearing role without a budget", () => {
    expect(problems({ role: `# Role\n${TURN}` })).toEqual([
      "prompt structure: role carries ## This turn but has no byte budget",
    ]);
  });
});

describe("single definitions", () => {
  const CLAUSE = "the shared clause says exactly what the rule needs to say";

  it("flags a clause shared by two differently worded sentences", () => {
    expect(
      problems({
        a: `Keep the diff small; ${CLAUSE}.`,
        b: `Keep the test real; ${CLAUSE}.`,
      }),
    ).toEqual([
      `prompt structure: a + b repeat one definition (own it in one fragment): ${CLAUSE}`,
    ]);
  });

  it("flags a six-word sentence repeated across fragments", () => {
    expect(
      problems({
        a: "A plausible diff is not evidence.",
        b: "A plausible diff is not evidence.",
      }),
    ).toEqual([
      "prompt structure: a + b repeat one definition (own it in one fragment): a plausible diff is not evidence",
    ]);
  });

  it("lets a five-word sentence repeat", () => {
    expect(
      problems({
        a: "Do not manufacture findings here.",
        b: "Do not manufacture findings here.",
      }),
    ).toEqual([]);
  });

  it("lets an allowlisted short repeat stand", () => {
    expect(
      problems({
        a: "- `approve`: the branch is sufficient. Continue.",
        b: "- `approve`: the branch is sufficient. Retry.",
      }),
    ).toEqual([]);
  });

  it("flags a sentence repeated inside one fragment", () => {
    const sentence = "A rule sentence that is more than eight words long here.";
    expect(
      problems({ a: `${sentence}\n\nOther text.\n\n${sentence}\n` }),
    ).toEqual([
      `prompt structure: a twice repeat one definition (own it in one fragment): ${sentence.slice(0, -1).toLowerCase()}`,
    ]);
  });

  it("ignores liquid variables when comparing sentences", () => {
    const found = problems({
      a: "Rule {{a}} says the shared rule must be stated once here.",
      b: "Rule {{b}} says the shared rule must be stated once here.",
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("a + b repeat one definition");
  });

  it("treats liquid tags and code blocks as non-sentences", () => {
    const code =
      "a one two three four five six seven eight nine ten code sentence";
    expect(
      problems({
        a: `{% include 'x' %}\n\`\`\`yaml\n${code}\n\`\`\`\n`,
        b: `\`\`\`yaml\n${code}\n\`\`\`\n{{ name }} one two three four five six seven eight nine ten`,
      }),
    ).toEqual([]);
  });
});

describe("architect and subarchitect shared body", () => {
  const SHARED = {
    "include/architect/bounds": "## Bounds\n",
    "include/author/architect/body": "## Turn order\n",
  };

  it("flags a role that stops including the shared body", () => {
    const found = problems({
      ...SHARED,
      "top/initial/architect":
        "{% include 'architect/bounds' %}{% include 'author/architect/body' %}",
      "top/initial/subarchitect": "{% include 'architect/bounds' %}",
    });
    expect(found).toEqual([
      "prompt structure: top/initial/subarchitect does not include the shared include/author/architect/body",
    ]);
  });

  it("flags the architect register rendered outside a depth branch", () => {
    const gated = problems({
      ...SHARED,
      "top/initial/architect":
        "{% include 'architect/bounds' %}{% include 'author/architect/body' %}",
      "top/initial/subarchitect":
        "{% include 'architect/bounds' %}{% include 'author/architect/body' %}",
      "include/architect/goal":
        '{% if depth == "2" %}\n### Architect register\n{% endif %}\n',
    });
    expect(gated).toEqual([]);
    const open = problems({
      ...SHARED,
      "top/initial/architect":
        "{% include 'architect/bounds' %}{% include 'author/architect/body' %}",
      "top/initial/subarchitect":
        "{% include 'architect/bounds' %}{% include 'author/architect/body' %}",
      "include/architect/goal":
        '{% if depth == "2" %}x{% endif %}\n### Architect register\n',
    });
    expect(open).toEqual([
      "prompt structure: include/architect/goal.md renders the architect register outside a depth branch",
    ]);
  });
});

describe("domain-neutral base prompt", () => {
  it("flags a software term outside the software fragment", () => {
    const found = problems({
      "top/initial/architect":
        "{% include 'architect/bounds' %}{% include 'author/architect/body' %}",
      "top/initial/subarchitect":
        "{% include 'architect/bounds' %}{% include 'author/architect/body' %}",
      "include/architect/bounds": "## Bounds\n",
      "include/author/architect/body":
        "## Turn order\n- Check test runtimes in the pack.\n",
    });
    expect(found).toContain(
      'prompt structure: top/initial/architect carries software term "test runtime" in include/author/architect/body.md, outside the software fragment',
    );
    expect(found).toContain(
      'prompt structure: top/initial/subarchitect carries software term "test runtime" in include/author/architect/body.md, outside the software fragment',
    );
  });

  it("allows software terms inside the software fragment", () => {
    const found = problems({
      "top/initial/architect":
        "{% include 'architect/bounds' %}{% include 'author/architect/body' %}",
      "top/initial/subarchitect":
        "{% include 'architect/bounds' %}{% include 'author/architect/body' %}",
      "include/architect/bounds": "## Bounds\n",
      "include/author/architect/body":
        '## Turn order\n{% if project_type != "" %}{% include "project-type/{{ project_type }}" %}{% endif %}\n',
      "include/project-type/software": "## Software\n- Clean code and CI/CD.\n",
    });
    expect(found).toEqual([]);
  });

  it("flags a synthetic architect-body that includes architect-software unconditionally", () => {
    const found = problems({
      "top/initial/architect":
        "{% include 'architect/bounds' %}{% include 'author/architect/body' %}",
      "top/initial/subarchitect":
        "{% include 'architect/bounds' %}{% include 'author/architect/body' %}",
      "include/architect/bounds": "## Bounds\n",
      "include/author/architect/body":
        "## Turn order\n{% include 'project-type/software' %}\n",
      "include/project-type/software": "## Software\n- Clean code and CI/CD.\n",
    });
    expect(found).toContain(
      'prompt structure: top/initial/architect renders software term "clean code" with empty project_type',
    );
    expect(found).toContain(
      'prompt structure: top/initial/architect renders software term "CI/CD" with empty project_type',
    );
    expect(found).toContain(
      'prompt structure: top/initial/subarchitect renders software term "clean code" with empty project_type',
    );
    expect(found).toContain(
      'prompt structure: top/initial/subarchitect renders software term "CI/CD" with empty project_type',
    );
  });

  it("flags a standalone architect-body with an unconditional software include or missing guard", () => {
    const unconditional = problems({
      "include/author/architect/body":
        "## Turn order\n{% include 'project-type/software' %}\n",
      "include/project-type/software": "## Software\n- Clean code and CI/CD.\n",
    });
    expect(unconditional).toContain(
      'prompt structure: include/author/architect/body renders software term "clean code" with empty project_type',
    );
    expect(unconditional).toContain(
      'prompt structure: include/author/architect/body renders software term "CI/CD" with empty project_type',
    );

    const unguardedDynamic = problems({
      "include/author/architect/body":
        '## Turn order\n{% include "project-type/{{ project_type }}" %}\n',
      "include/project-type/software": "## Software\n- Clean code.\n",
    });
    expect(unguardedDynamic).toEqual([
      expect.stringContaining(
        "prompt structure: include/author/architect/body failed to render with empty project_type:",
      ),
    ]);
  });
});

describe("self-improve shared fragments", () => {
  const TURN_OK = "## Rules\n\n- Fine.\n\n## This turn\n\n- plan: `{{a}}`\n";
  const BIG = {
    "assess-run": 10_000,
    "codebase-review": 10_000,
    "status-review": 10_000,
  };

  it("accepts roles that include the shared fragments and keep cuts cut", () => {
    expect(
      problems(
        {
          "top/initial/assess-run": `{% include 'rules/goal-directory' %}\n\nAssess.\n\n${TURN_OK}`,
          "top/initial/codebase-review": `{% include 'rules/goal-directory' %}\n{% include 'review/output' %}\n\nCodebase.\n\n${TURN_OK}`,
          "top/initial/status-review": `{% include 'rules/goal-directory' %}\n{% include 'review/output' %}\n\nStatus.\n\n${TURN_OK}`,
        },
        BIG,
      ),
    ).toEqual([]);
  });

  it("flags a missing goal-directory include and its repeated sentence", () => {
    expect(
      problems(
        {
          "top/initial/assess-run": `You assess.\n\nThe goal directory is the directory holding the intent at X.\n\n${TURN_OK}`,
        },
        BIG,
      ),
    ).toEqual([
      "prompt structure: top/initial/assess-run does not include the shared include/rules/goal-directory",
      "prompt structure: top/initial/assess-run repeats the shared goal-directory sentence instead of including include/rules/goal-directory",
    ]);
  });

  it("flags a missing review-output include and a repeated line", () => {
    const found = problems(
      {
        "top/initial/status-review": `{% include 'rules/goal-directory' %}\n\n- With no findings, \`## Findings\` holds \`none\` and \`## Checked\` lists what held.\n\n${TURN_OK}`,
      },
      BIG,
    );
    expect(found[0]).toBe(
      "prompt structure: top/initial/status-review does not include the shared include/review/output",
    );
    expect(
      found.some((problem) =>
        problem.includes("repeats a shared review-output line"),
      ),
    ).toBe(true);
  });

  it("flags Rules restatements and the cut pack-render clause", () => {
    const found = problems(
      {
        "top/initial/assess-run": `{% include 'rules/goal-directory' %}\n\nAssess.\n\n## Rules\n\n- no plan edits, no code change.\n\n## This turn\n\n- plan: \`{{a}}\`\nWrite the file; the script renders the pack from it after your turn.\n`,
        "top/initial/status-review": `{% include 'rules/goal-directory' %}\n{% include 'review/output' %}\n\nStatus.\n\n## Rules\n\n- no verdict on the plan.\n\n## This turn\n\n- plan: \`{{b}}\`\n`,
      },
      BIG,
    );
    expect(found).toContain(
      'prompt structure: top/initial/assess-run Rules restates "no plan edits" already in its intro',
    );
    expect(found).toContain(
      'prompt structure: top/initial/assess-run Rules restates "no code change" already in its intro',
    );
    expect(found).toContain(
      'prompt structure: top/initial/status-review Rules restates "no verdict on the plan" already in its intro',
    );
    expect(found).toContain(
      "prompt structure: assess-run repeats the cut pack-render clause",
    );
  });

  it("ignores a Rules-matching phrase outside the Rules section", () => {
    expect(
      problems(
        {
          "top/initial/assess-run": `{% include 'rules/goal-directory' %}\n\nAn intro can say no plan edits are possible here.\n\n${TURN_OK}`,
        },
        BIG,
      ),
    ).toEqual([]);
  });

  it("ignores the turn block when comparing definitions", () => {
    const turnLine =
      "- plan: `{{plan_path}}` (read-only for you; the architect edits it)";
    expect(
      problems(
        {
          "top/initial/assess-run": `{% include 'rules/goal-directory' %}\n\nIntro about one thing here now.\n\n## This turn\n\n${turnLine}\n`,
          "top/initial/status-review": `{% include 'rules/goal-directory' %}\n{% include 'review/output' %}\n\nIntro about another thing here.\n\n## This turn\n\n${turnLine}\n`,
        },
        BIG,
      ),
    ).toEqual([]);
  });
});
