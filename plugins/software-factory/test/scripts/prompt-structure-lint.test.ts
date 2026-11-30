import { describe, expect, it } from "bun:test";
import type { PromptFragment } from "../../scripts/prompt-inventory.js";
import { structureProblems } from "../../scripts/prompt-structure-lint.js";

function fragment(name: string, text: string): PromptFragment {
  const includes = [...text.matchAll(/include\s+'([^']+)'/g)].map((m) => m[1]!);
  return { name, file: `${name}.md`, text, includes };
}

function problems(
  files: Record<string, string>,
  budgets: Record<string, number> = {},
): string[] {
  const fragments = Object.entries(files).map(([name, text]) =>
    fragment(name, text),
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

  it("excuses a repeat its holder allow-lists", () => {
    const unit =
      "round 1 carries the cleanliness revision turn's summary/replies and is otherwise empty";
    expect(problems({ "qa-turn": `${unit}.`, other: `${unit}.` })).toEqual([]);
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
    "architect-bounds": "## Bounds\n",
    "architect-body": "## Turn order\n",
  };

  it("flags a role that stops including the shared body", () => {
    const found = problems({
      ...SHARED,
      architect:
        "{% include 'architect-bounds' %}{% include 'architect-body' %}",
      subarchitect: "{% include 'architect-bounds' %}",
    });
    expect(found).toEqual([
      "prompt structure: subarchitect does not include the shared architect-body",
    ]);
  });

  it("flags the architect register rendered outside a depth branch", () => {
    const gated = problems({
      ...SHARED,
      architect:
        "{% include 'architect-bounds' %}{% include 'architect-body' %}",
      subarchitect:
        "{% include 'architect-bounds' %}{% include 'architect-body' %}",
      goal: '{% if depth == "2" %}\n### Architect register\n{% endif %}\n',
    });
    expect(gated).toEqual([]);
    const open = problems({
      ...SHARED,
      architect:
        "{% include 'architect-bounds' %}{% include 'architect-body' %}",
      subarchitect:
        "{% include 'architect-bounds' %}{% include 'architect-body' %}",
      goal: '{% if depth == "2" %}x{% endif %}\n### Architect register\n',
    });
    expect(open).toEqual([
      "prompt structure: goal.md renders the architect register outside a depth branch",
    ]);
  });
});
