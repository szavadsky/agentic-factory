import { describe, expect, it } from "bun:test";
import path from "node:path";
import { canonicalPromptLibrary } from "../../src/kernel/prompt-contract-config.js";
import type { PromptContractRule } from "../../src/kernel/prompt-contract-types.js";
import {
  analyzePromptTree,
  defs,
  findingRules,
  findingsOf,
  promptTree,
  withoutFieldFindings,
} from "./prompt-contract-helpers.js";

const tree = promptTree("prompt-contract-");
const { write } = tree;

const top = (name: string, body: string, ...extra: string[]) =>
  write(`prompts/top/initial/${name}.md`, `${body}\n${defs(...extra)}`);

const sharedInclude = (text: string) =>
  write("prompts/include/rules/shared.md", `${text}\n`);

const analyze = () => analyzePromptTree(tree.root);

const found = (rule: PromptContractRule) =>
  findingsOf(analyze().findings, rule);

const sharedGraph = (
  analysis: ReturnType<typeof analyzePromptTree> = analyze(),
) =>
  analysis.includes.find(
    (include) => include.identity === "include/rules/shared",
  );

describe("prompt contract: definitions and include graph", () => {
  it("passes a top declaring TASKFILE in a final definitions block", () => {
    top("alpha", "Do TASKFILE in W.");
    expect(withoutFieldFindings(analyze().findings)).toEqual([]);
  });

  it("fails a top without a final definitions block", () => {
    write("prompts/top/initial/alpha.md", "Just prose.\n");
    const { findings } = analyze();
    expect(findingRules(findings)).toContain("definitions-block");
    expect(findings[0]?.message).toContain("no final definitions block");
  });

  it("fails a top whose definitions block is not final", () => {
    write(
      "prompts/top/initial/alpha.md",
      `Do TASKFILE.\n${defs()}trailing prose\n`,
    );
    expect(found("definitions-block")).toContainEqual(
      expect.stringContaining("not final"),
    );
  });

  it("fails an orphan include", () => {
    top("alpha", "{% include 'rules/missing' %}");
    expect(found("orphan-include")).toContainEqual(
      expect.stringContaining("rules/missing"),
    );
  });

  it("fails an include variable no top chain defines", () => {
    top("alpha", "{% include 'rules/shared' %}");
    sharedInclude("Value {{ ghost }}.");
    expect(found("include-variable")).toContainEqual(
      expect.stringMatching(/ghost.*no top chain|no top chain.*ghost/),
    );
  });

  it("accepts a defined-guarded include variable defined by only one chain", () => {
    top("alpha", "{% include 'rules/shared' %}", "- `X` = `one`");
    top("beta", "{% include 'rules/shared' %}");
    sharedInclude("{% if defined(X) %}value {{ X }}{% endif %}");
    const analysis = analyze();
    expect(withoutFieldFindings(analysis.findings)).toEqual([]);
    const shared = sharedGraph(analysis);
    expect(shared?.superset).toContain("X");
    expect(shared?.intersection).not.toContain("X");
    expect(shared?.guarded).toEqual(["X"]);
  });

  it("fails an unguarded include variable not defined by every chain", () => {
    top("alpha", "{% include 'rules/shared' %}", "- `X` = `one`");
    top("beta", "{% include 'rules/shared' %}");
    sharedInclude("Value {{ X }}.");
    expect(found("include-variable")).toContainEqual(
      expect.stringContaining("do not all define"),
    );
  });

  it("counts a variable supplied only by a cause message", () => {
    top("alpha", "Do TASKFILE.");
    write(
      "prompts/top/messages/cause.md",
      `{% include 'rules/shared' %}\n${defs("- `Z` = `zz`")}`,
    );
    sharedInclude("Value {{ Z }}.");
    const analysis = analyze();
    expect(withoutFieldFindings(analysis.findings)).toEqual([]);
    expect(sharedGraph(analysis)?.chains).toEqual(["top/messages/cause"]);
  });

  it("does not credit a message's declarations to top chains that never receive it", () => {
    top("alpha", "{% include 'rules/shared' %}", "- `X` = `one`");
    top("beta", "{% include 'rules/shared' %}");
    write("prompts/top/messages/note.md", `Note.\n${defs("- `X` = `note`")}`);
    sharedInclude("Value {{ X }}.");
    expect(found("include-variable")).toContainEqual(
      expect.stringContaining("top/initial/beta"),
    );
    const shared = sharedGraph();
    expect(shared?.intersection).not.toContain("X");
    expect(shared?.superset).toContain("X");
  });

  it("ignores include tags and defined guards inside raw blocks", () => {
    top(
      "alpha",
      "{% raw %}{% include 'rules/missing' %} defined(X) {{ X }}{% endraw %}",
    );
    expect(withoutFieldFindings(analyze().findings)).toEqual([]);
  });
});

describe("prompt contract: prefix, addendum, hydration and tone", () => {
  it("fails a launch-level variable, in text or a condition, before the definitions of initial or resumed-denovo tops", () => {
    for (const [name, body] of [
      ["alpha", "Setup {{ saga_reminder }}"],
      ["gamma", "{% if saga_reminder %}hi{% endif %}"],
    ] as const) {
      top(name, body);
      write(`prompts/top/resumed-denovo/${name}.md`, `${body}\n${defs()}`);
    }
    top("beta", "Types {{ task_types }}");
    const prefix = analyze().findings.filter(
      (finding) => finding.rule === "prefix",
    );
    expect(
      prefix
        .filter((finding) => finding.message.includes("saga_reminder"))
        .map((finding) => finding.identity)
        .sort(),
    ).toEqual([
      "top/initial/alpha",
      "top/initial/gamma",
      "top/resumed-denovo/alpha",
      "top/resumed-denovo/gamma",
    ]);
    expect(prefix.map((finding) => finding.identity)).not.toContain(
      "top/initial/beta",
    );
  });

  it("fails an addendum after the definitions", () => {
    top("alpha", "Do TASKFILE.");
    write("repo/top/initial/alpha.addendum.md", "Extra repo rule.\n");
    const { findings } = analyzePromptTree(tree.root, {
      layers: [
        { dir: path.join(tree.root, "repo") },
        { dir: path.join(tree.root, "prompts") },
      ],
    });
    expect(findingsOf(findings, "prefix")).toContainEqual(
      expect.stringMatching(/addendum.*after the definitions/),
    );
  });

  it("fails an artifact-body variable and passes path references", () => {
    top("alpha", "{% include 'rules/findings' %}");
    write("prompts/include/rules/findings.md", "Read {{ findings }}.\n");
    expect(found("hydration")).toContainEqual(
      expect.stringContaining('"findings"'),
    );
  });

  it("fails ALL-CAPS prose words and must/critical, exempting code and declarations", () => {
    top("alpha", "Do TASKFILE, this MUST happen and critical too; NEVER skip.");
    const tone = found("tone").join("\n");
    for (const word of ['"must"', '"critical"', '"NEVER"'])
      expect(tone).toContain(word);
    expect(tone).not.toContain('"TASKFILE"');
  });

  it("exempts code spans from tone words", () => {
    top("alpha", "Use `must`, `critical` and `ALL_CAPS` as examples.");
    expect(found("tone")).toEqual([]);
  });

  it("attributes a merged addendum's syntax error to the addendum file", () => {
    write("prompts/include/rules/calibration.md", "Base calibration.\n");
    const addendum = "run/include/rules/calibration.addendum.md";
    write(addendum, "Broken {% if %} addendum.\n");
    const runFile = path.join(tree.root, addendum);
    const files = analyzePromptTree(tree.root, {
      layers: [
        { dir: path.join(tree.root, "run"), sourceFile: runFile },
        { dir: path.join(tree.root, "prompts") },
      ],
    })
      .findings.filter((finding) => finding.rule === "syntax")
      .map((finding) => finding.file);
    expect(files).toContain(runFile);
    expect(files).not.toContain(
      path.join(tree.root, "prompts/include/rules/calibration.md"),
    );
  });

  it("fails a schema file under schemas_dir the kernel does not write", () => {
    top("alpha", "Write {{ schemas_dir }}/ghost.schema.json.");
    top("beta", "Write {{ schemas_dir }}/task.schema.json.");
    write(
      "prompts/top/resumed/alpha.md",
      `Resume with {{ schemas_dir }}/ghost-resumed.schema.json.\n${defs()}`,
    );
    const references = found("schema-reference");
    expect(references).toContainEqual(
      expect.stringMatching(/^top\/initial\/alpha .*ghost\.schema\.json/),
    );
    expect(references).toContainEqual(
      expect.stringMatching(
        /^top\/resumed\/alpha .*ghost-resumed\.schema\.json/,
      ),
    );
    expect(references.join("\n")).not.toContain("top/initial/beta");
  });
});

describe("prompt contract: definitions include items", () => {
  it("declares and renders the items of included fragments, nested and overlaid", () => {
    const item = "- {% include 'definitions/outer' %}";
    top("alpha", "Do TASKFILE at TREE.", item);
    write("prompts/top/messages/note.md", `Tree {{ TREE }}.\n${defs(item)}`);
    write(
      "prompts/include/definitions/outer.md",
      "`BASE` = `{{ base_hash }}`\n- {% include 'definitions/inner' %}",
    );
    write("prompts/include/definitions/inner.md", "`TREE` = `{{ worktree }}`");
    expect(withoutFieldFindings(analyze().findings)).toEqual([]);

    write(
      "overlay/include/definitions/inner.md",
      "`TREE` = `over/{{ worktree }}`",
    );
    const library = canonicalPromptLibrary([
      { dir: path.join(tree.root, "overlay") },
      { dir: path.join(tree.root, "prompts") },
    ]);
    const rendered = library.render("note", {
      task_path: "/t",
      base_hash: "abc",
      worktree: "/w",
    });
    expect(rendered).toBe(
      "Tree over//w.- `TASKFILE` = `/t`\n- `BASE` = `abc`\n- `TREE` = `over//w`",
    );
  });

  it("analyses definitions-content includes per layer stack, not per text", () => {
    const note = `Note.\n${defs("- {% include 'definitions/common' %}")}`;
    for (const [stack, variable] of [
      ["stack-a", "AAA_ONLY"],
      ["stack-b", "BBB_ONLY"],
    ] as const) {
      write(`${stack}/prompts/top/messages/note.md`, note);
      write(
        `${stack}/prompts/include/definitions/common.md`,
        "`D` = {% include 'rules/extra' %}",
      );
      write(`${stack}/prompts/include/rules/extra.md`, `{{ ${variable} }}`);
    }
    const placeholders = (stack: string) =>
      canonicalPromptLibrary([
        { dir: path.join(tree.root, stack, "prompts") },
      ]).placeholders("note");
    expect(placeholders("stack-a")).toContain("AAA_ONLY");
    const second = placeholders("stack-b");
    expect(second).toContain("BBB_ONLY");
    expect(second).not.toContain("AAA_ONLY");
  });

  it("fails a missing, recursive or clashing included fragment", () => {
    top(
      "alpha",
      "Do TASKFILE.",
      "- {% include 'definitions/gone' %}",
      "- {% include 'definitions/loop' %}",
      "- {% include 'definitions/clash' %}",
    );
    write(
      "prompts/include/definitions/loop.md",
      "`BASE` = `{{ base_hash }}`\n- {% include 'definitions/loop' %}",
    );
    write(
      "prompts/include/definitions/clash.md",
      "`TASKFILE` = `{{ task_path }}`",
    );
    const messages = found("definitions-block").join("\n");
    expect(messages).toContain('missing fragment "include/definitions/gone"');
    expect(messages).toContain('includes "definitions/loop" recursively');
    expect(messages).toContain('declares "TASKFILE" more than once');
  });
});
