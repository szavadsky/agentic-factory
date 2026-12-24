import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { canonicalPromptLibrary } from "../../src/kernel/prompt-contract-config.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";
import {
  analyzePromptTree,
  defs,
  findingRules,
  withoutFieldFindings,
} from "./prompt-contract-helpers.js";

let root: string;

beforeEach(() => {
  root = makeTmp("prompt-contract-");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(relative: string, text: string): void {
  writeTmpFile(root, relative, text);
}

describe("prompt contract: definitions and include graph", () => {
  it("passes a top declaring TASKFILE in a final definitions block", () => {
    write("prompts/top/initial/alpha.md", `Do TASKFILE in W.\n${defs()}`);
    expect(withoutFieldFindings(analyzePromptTree(root).findings)).toEqual([]);
  });

  it("fails a top without a final definitions block", () => {
    write("prompts/top/initial/alpha.md", "Just prose.\n");
    const findings = analyzePromptTree(root).findings;
    expect(findingRules(findings)).toContain("definitions-block");
    expect(findings[0]?.message).toContain("no final definitions block");
  });

  it("fails a top whose definitions block is not final", () => {
    write(
      "prompts/top/initial/alpha.md",
      `Do TASKFILE.\n${defs()}trailing prose\n`,
    );
    const findings = analyzePromptTree(root).findings;
    expect(findingRules(findings)).toContain("definitions-block");
    expect(
      findings.some((finding) => finding.message.includes("not final")),
    ).toBe(true);
  });

  it("fails an orphan include", () => {
    write(
      "prompts/top/initial/alpha.md",
      `{% include 'rules/missing' %}\n${defs()}`,
    );
    const findings = analyzePromptTree(root).findings;
    expect(
      findings.some(
        (finding) =>
          finding.rule === "orphan-include" &&
          finding.message.includes("rules/missing"),
      ),
    ).toBe(true);
  });

  it("fails an include variable no top chain defines", () => {
    write(
      "prompts/top/initial/alpha.md",
      `{% include 'rules/shared' %}\n${defs()}`,
    );
    write("prompts/include/rules/shared.md", "Value {{ ghost }}.\n");
    const findings = analyzePromptTree(root).findings;
    expect(
      findings.some(
        (finding) =>
          finding.rule === "include-variable" &&
          finding.message.includes("ghost") &&
          finding.message.includes("no top chain"),
      ),
    ).toBe(true);
  });

  it("accepts a defined-guarded include variable defined by only one chain", () => {
    write(
      "prompts/top/initial/alpha.md",
      `{% include 'rules/shared' %}\n${defs("- `X` = `one`")}`,
    );
    write(
      "prompts/top/initial/beta.md",
      `{% include 'rules/shared' %}\n${defs()}`,
    );
    write(
      "prompts/include/rules/shared.md",
      "{% if defined(X) %}value {{ X }}{% endif %}\n",
    );
    const analysis = analyzePromptTree(root);
    expect(withoutFieldFindings(analysis.findings)).toEqual([]);
    const shared = analysis.includes.find(
      (include) => include.identity === "include/rules/shared",
    );
    expect(shared?.superset).toContain("X");
    expect(shared?.intersection).not.toContain("X");
    expect(shared?.guarded).toEqual(["X"]);
  });

  it("fails an unguarded include variable not defined by every chain", () => {
    write(
      "prompts/top/initial/alpha.md",
      `{% include 'rules/shared' %}\n${defs("- `X` = `one`")}`,
    );
    write(
      "prompts/top/initial/beta.md",
      `{% include 'rules/shared' %}\n${defs()}`,
    );
    write("prompts/include/rules/shared.md", "Value {{ X }}.\n");
    const findings = analyzePromptTree(root).findings;
    expect(
      findings.some(
        (finding) =>
          finding.rule === "include-variable" &&
          finding.message.includes("do not all define"),
      ),
    ).toBe(true);
  });

  it("counts a variable supplied only by a cause message", () => {
    write("prompts/top/initial/alpha.md", `Do TASKFILE.\n${defs()}`);
    write(
      "prompts/top/messages/cause.md",
      `{% include 'rules/shared' %}\n${defs("- `Z` = `zz`")}`,
    );
    write("prompts/include/rules/shared.md", "Value {{ Z }}.\n");
    const analysis = analyzePromptTree(root);
    expect(withoutFieldFindings(analysis.findings)).toEqual([]);
    const shared = analysis.includes.find(
      (include) => include.identity === "include/rules/shared",
    );
    expect(shared?.chains).toEqual(["top/messages/cause"]);
  });

  it("does not credit a message's declarations to top chains that never receive it", () => {
    write(
      "prompts/top/initial/alpha.md",
      `{% include 'rules/shared' %}\n${defs("- `X` = `one`")}`,
    );
    write(
      "prompts/top/initial/beta.md",
      `{% include 'rules/shared' %}\n${defs()}`,
    );
    write("prompts/top/messages/note.md", `Note.\n${defs("- `X` = `note`")}`);
    write("prompts/include/rules/shared.md", "Value {{ X }}.\n");
    const analysis = analyzePromptTree(root);
    const findings = analysis.findings;
    expect(
      findings.some(
        (finding) =>
          finding.rule === "include-variable" &&
          (finding.identity === "top/initial/beta" ||
            finding.message.includes("top/initial/beta")),
      ),
    ).toBe(true);
    const shared = analysis.includes.find(
      (include) => include.identity === "include/rules/shared",
    );
    expect(shared?.intersection).not.toContain("X");
    expect(shared?.superset).toContain("X");
  });

  it("ignores include tags and defined guards inside raw blocks", () => {
    write(
      "prompts/top/initial/alpha.md",
      `{% raw %}{% include 'rules/missing' %} defined(X) {{ X }}{% endraw %}\n${defs()}`,
    );
    expect(withoutFieldFindings(analyzePromptTree(root).findings)).toEqual([]);
  });
});

describe("prompt contract: prefix, addendum, hydration and tone", () => {
  it("fails a launch-level variable before the definitions of initial or resumed-denovo tops", () => {
    write(
      "prompts/top/initial/alpha.md",
      `Setup {{ saga_reminder }}\n${defs()}`,
    );
    write(
      "prompts/top/resumed-denovo/alpha.md",
      `Setup {{ saga_reminder }}\n${defs()}`,
    );
    write("prompts/top/initial/beta.md", `Types {{ task_types }}\n${defs()}`);
    const findings = analyzePromptTree(root).findings.filter(
      (finding) => finding.rule === "prefix",
    );
    expect(
      findings.some(
        (finding) =>
          finding.identity === "top/initial/alpha" &&
          finding.message.includes("saga_reminder"),
      ),
    ).toBe(true);
    expect(
      findings.some(
        (finding) =>
          finding.identity === "top/resumed-denovo/alpha" &&
          finding.message.includes("saga_reminder"),
      ),
    ).toBe(true);
    expect(
      findings.some((finding) => finding.identity === "top/initial/beta"),
    ).toBe(false);
  });

  it("fails a launch-level variable in a condition before the definitions", () => {
    write(
      "prompts/top/initial/alpha.md",
      `{% if saga_reminder %}hi{% endif %}\n${defs()}`,
    );
    write(
      "prompts/top/resumed-denovo/alpha.md",
      `{% if saga_reminder %}again{% endif %}\n${defs()}`,
    );
    const findings = analyzePromptTree(root).findings.filter(
      (finding) =>
        finding.rule === "prefix" && finding.message.includes("saga_reminder"),
    );
    expect(findings.map((finding) => finding.identity).sort()).toEqual([
      "top/initial/alpha",
      "top/resumed-denovo/alpha",
    ]);
  });

  it("fails an addendum after the definitions", () => {
    write("prompts/top/initial/alpha.md", `Do TASKFILE.\n${defs()}`);
    write("repo/top/initial/alpha.addendum.md", "Extra repo rule.\n");
    const findings = analyzePromptTree(root, {
      layers: [
        { dir: path.join(root, "repo") },
        { dir: path.join(root, "prompts") },
      ],
    }).findings;
    expect(
      findings.some(
        (finding) =>
          finding.rule === "prefix" &&
          finding.message.includes("addendum") &&
          finding.message.includes("after the definitions"),
      ),
    ).toBe(true);
  });

  it("fails an artifact-body variable and passes path references", () => {
    write(
      "prompts/top/initial/alpha.md",
      `{% include 'rules/findings' %}\n${defs()}`,
    );
    write("prompts/include/rules/findings.md", "Read {{ findings }}.\n");
    const findings = analyzePromptTree(root).findings;
    expect(
      findings.some(
        (finding) =>
          finding.rule === "hydration" &&
          finding.message.includes('"findings"'),
      ),
    ).toBe(true);
  });

  it("fails ALL-CAPS prose words and must/critical, exempting code and declarations", () => {
    write(
      "prompts/top/initial/alpha.md",
      `Do TASKFILE, this MUST happen and critical too; NEVER skip.\n${defs()}`,
    );
    const findings = analyzePromptTree(root).findings;
    const tone = findings.filter((finding) => finding.rule === "tone");
    expect(tone.some((finding) => finding.message.includes('"must"'))).toBe(
      true,
    );
    expect(tone.some((finding) => finding.message.includes('"critical"'))).toBe(
      true,
    );
    expect(tone.some((finding) => finding.message.includes('"NEVER"'))).toBe(
      true,
    );
    expect(tone.some((finding) => finding.message.includes('"TASKFILE"'))).toBe(
      false,
    );
  });

  it("exempts code spans from tone words", () => {
    write(
      "prompts/top/initial/alpha.md",
      "Use `must`, `critical` and `ALL_CAPS` as examples.\n" + defs(),
    );
    const tone = analyzePromptTree(root).findings.filter(
      (finding) => finding.rule === "tone",
    );
    expect(tone).toEqual([]);
  });

  it("attributes a merged addendum's syntax error to the addendum file", () => {
    write("prompts/include/rules/calibration.md", "Base calibration.\n");
    const runFile = path.join(
      root,
      "run/include/rules/calibration.addendum.md",
    );
    write(
      "run/include/rules/calibration.addendum.md",
      "Broken {% if %} addendum.\n",
    );
    const baseFile = path.join(root, "prompts/include/rules/calibration.md");
    const findings = analyzePromptTree(root, {
      layers: [
        { dir: path.join(root, "run"), sourceFile: runFile },
        { dir: path.join(root, "prompts") },
      ],
    }).findings;
    expect(
      findings.some(
        (finding) => finding.rule === "syntax" && finding.file === runFile,
      ),
    ).toBe(true);
    expect(
      findings.some(
        (finding) => finding.rule === "syntax" && finding.file === baseFile,
      ),
    ).toBe(false);
  });

  it("fails a schema file under schemas_dir the kernel does not write", () => {
    write(
      "prompts/top/initial/alpha.md",
      "Write {{ schemas_dir }}/" + "ghost.schema.json.\n" + defs(),
    );
    write(
      "prompts/top/initial/beta.md",
      `Write {{ schemas_dir }}/task.schema.json.\n${defs()}`,
    );
    write(
      "prompts/top/resumed/alpha.md",
      "Resume with {{ schemas_dir }}/ghost-resumed.schema.json.\n" + defs(),
    );
    const findings = analyzePromptTree(root).findings;
    expect(
      findings.some(
        (finding) =>
          finding.rule === "schema-reference" &&
          finding.identity === "top/initial/alpha" &&
          finding.message.includes("ghost.schema.json"),
      ),
    ).toBe(true);
    expect(
      findings.some(
        (finding) =>
          finding.rule === "schema-reference" &&
          finding.identity === "top/resumed/alpha" &&
          finding.message.includes("ghost-resumed.schema.json"),
      ),
    ).toBe(true);
    expect(
      findings.some(
        (finding) =>
          finding.rule === "schema-reference" &&
          finding.identity === "top/initial/beta",
      ),
    ).toBe(false);
  });
});

describe("prompt contract: definitions include items", () => {
  it("declares and renders the items of included fragments, nested and overlaid", () => {
    const item = "- {% include 'definitions/outer' %}";
    write(
      "prompts/top/initial/alpha.md",
      `Do TASKFILE at TREE.\n${defs(item)}`,
    );
    write("prompts/top/messages/note.md", `Tree {{ TREE }}.\n${defs(item)}`);
    write(
      "prompts/include/definitions/outer.md",
      "`BASE` = `{{ base_hash }}`\n- {% include 'definitions/inner' %}",
    );
    write("prompts/include/definitions/inner.md", "`TREE` = `{{ worktree }}`");
    const analysis = analyzePromptTree(root);
    expect(withoutFieldFindings(analysis.findings)).toEqual([]);
    write(
      "overlay/include/definitions/inner.md",
      "`TREE` = `over/{{ worktree }}`",
    );
    const library = canonicalPromptLibrary([
      { dir: path.join(root, "overlay") },
      { dir: path.join(root, "prompts") },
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
    const common = "`D` = {% include 'rules/extra' %}";
    write("stack-a/prompts/top/messages/note.md", note);
    write("stack-b/prompts/top/messages/note.md", note);
    write("stack-a/prompts/include/definitions/common.md", common);
    write("stack-b/prompts/include/definitions/common.md", common);
    write("stack-a/prompts/include/rules/extra.md", "{{ AAA_ONLY }}");
    write("stack-b/prompts/include/rules/extra.md", "{{ BBB_ONLY }}");
    const firstLibrary = canonicalPromptLibrary([
      { dir: path.join(root, "stack-a/prompts") },
    ]);
    expect(firstLibrary.placeholders("note")).toContain("AAA_ONLY");
    const library = canonicalPromptLibrary([
      { dir: path.join(root, "stack-b/prompts") },
    ]);
    expect(library.placeholders("note")).toContain("BBB_ONLY");
    expect(library.placeholders("note")).not.toContain("AAA_ONLY");
  });

  it("fails a missing, recursive or clashing included fragment", () => {
    write(
      "prompts/top/initial/alpha.md",
      `Do TASKFILE.\n${defs(
        "- {% include 'definitions/gone' %}",
        "- {% include 'definitions/loop' %}",
        "- {% include 'definitions/clash' %}",
      )}`,
    );
    write(
      "prompts/include/definitions/loop.md",
      "`BASE` = `{{ base_hash }}`\n- {% include 'definitions/loop' %}",
    );
    write(
      "prompts/include/definitions/clash.md",
      "`TASKFILE` = `{{ task_path }}`",
    );
    const messages = analyzePromptTree(root)
      .findings.filter((finding) => finding.rule === "definitions-block")
      .map((finding) => finding.message)
      .join("\n");
    expect(messages).toContain('missing fragment "include/definitions/gone"');
    expect(messages).toContain('includes "definitions/loop" recursively');
    expect(messages).toContain('declares "TASKFILE" more than once');
  });
});
