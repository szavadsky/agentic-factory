import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { packageRoot } from "../../src/core/package-root.js";
import { canonicalPromptLibrary } from "../../src/kernel/prompt-contract-config.js";
import { buildPromptContractModel } from "../../src/kernel/prompt-contract-graph.js";
import type { PromptContractFinding } from "../../src/kernel/prompt-contract-types.js";
import { proseFindings } from "../../src/kernel/prompt-contract-vars.js";
import { promptContractProblems } from "../../src/kernel/prompt-contract.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";
import { analyzePromptTree, defs } from "./prompt-contract-helpers.js";

setDefaultTimeout(30_000);

let root: string;

beforeEach(() => {
  root = makeTmp("prompt-contract-names-");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(relative: string, text: string): void {
  writeTmpFile(root, relative, text);
}

/** `file name` of every undefined-name finding over the temp tree. */
function undefinedNames(
  options: Parameters<typeof analyzePromptTree>[1] = {},
): string[] {
  return analyzePromptTree(root, options)
    .findings.filter((finding) => finding.rule === "undefined-name")
    .map((finding) => {
      const name = /backticked name "([^"]+)"/.exec(finding.message)?.[1];
      return `${path.relative(path.join(root, "prompts"), finding.file)} ${name}`;
    })
    .sort();
}

function nameProblems(treeRoot: string): string[] {
  return promptContractProblems(treeRoot).filter((problem) =>
    problem.includes("backticked name"),
  );
}

describe("prompt contract: backticked names", () => {
  it("fails names no fragment of the chain declares, in a top and its includes", () => {
    write(
      "prompts/top/initial/alpha.md",
      `Merge in \`W\`.\n{% include 'output/body' %}\n${defs()}`,
    );
    write(
      "prompts/include/output/body.md",
      "Changes in `PR`; signal `PENDING_SIGNAL`.\n",
    );
    expect(undefinedNames()).toEqual([
      "include/output/body.md PENDING_SIGNAL",
      "include/output/body.md PR",
      "top/initial/alpha.md W",
    ]);
    expect(nameProblems(root)).toContainEqual(
      expect.stringMatching(/top[/\\]initial[/\\]alpha\.md: .*"W"/),
    );
  });

  it("passes names declared by the top or by another fragment of the chain", () => {
    write(
      "prompts/top/initial/alpha.md",
      `Merge in \`W\`.\n{% include 'output/body' %}\n${defs("- `W` = `tree`")}`,
    );
    write(
      "prompts/include/output/body.md",
      [
        "Signal `PENDING_SIGNAL`.",
        "{%- comment -%}definitions{%- endcomment -%}",
        "- `PENDING_SIGNAL` = `signal`",
        "{%- comment -%}enddefinitions{%- endcomment -%}",
        "",
      ].join("\n"),
    );
    expect(undefinedNames()).toEqual([]);
  });

  it("does not let one chain's declaration cover another chain", () => {
    write(
      "prompts/top/initial/alpha.md",
      `{% include 'output/body' %}\n${defs()}`,
    );
    write(
      "prompts/top/initial/beta.md",
      `{% include 'output/body' %}\n${defs("- `W` = `tree`")}`,
    );
    write("prompts/include/output/body.md", "Merge in `W`.\n");
    expect(undefinedNames()).toEqual(["include/output/body.md W"]);
  });

  it("lets a message use a recipient top's names, never the reverse", () => {
    write(
      "prompts/top/initial/alpha.md",
      `Read \`NOTE\`.\n${defs("- `INCIDENT` = `log`")}`,
    );
    write(
      "prompts/top/messages/ping.md",
      `Read \`INCIDENT\` and \`GHOST\`.\n${defs("- `NOTE` = `note`")}`,
    );
    expect(undefinedNames()).toEqual([
      "top/initial/alpha.md NOTE",
      "top/messages/ping.md GHOST",
    ]);
  });

  it("compares a name embedded in a command: undeclared, declared, listed", () => {
    write(
      "prompts/top/initial/alpha.md",
      `{% include 'output/body' %}\n${defs()}`,
    );
    write("prompts/include/output/body.md", "Read `git -C CHECKOUT log`.\n");
    expect(undefinedNames()).toEqual(["include/output/body.md CHECKOUT"]);
    expect(nameProblems(root)).toContainEqual(
      expect.stringMatching(/include[/\\]output[/\\]body\.md: .*"CHECKOUT"/),
    );
    expect(undefinedNames({ literalNames: new Set(["CHECKOUT"]) })).toEqual([]);
    write(
      "prompts/top/initial/alpha.md",
      `{% include 'output/body' %}\n${defs("- `CHECKOUT` = `tree`")}`,
    );
    expect(undefinedNames()).toEqual([]);
  });

  it("finds names in paths, placeholders, ranges and options", () => {
    write(
      "prompts/top/initial/alpha.md",
      [
        "Edit `TD/<slug>.md` and `W/plan.md`; see `epic: EP.` here.",
        "Run `git diff BASE..TIP` with `--dir=ROOT {{ task_path }}`.",
        defs(),
      ].join("\n"),
    );
    expect(undefinedNames()).toEqual(
      ["BASE", "EP", "ROOT", "TD", "TIP", "W"].map(
        (name) => `top/initial/alpha.md ${name}`,
      ),
    );
  });

  it("leaves flags, shell and Liquid expansions and file names in spans", () => {
    write(
      "prompts/top/initial/alpha.md",
      [
        "Run `git -C dir log -S x`, `cd $HOME/x ${ROOT}/y` and `ls README.md`.",
        "Open `{{ CHECKOUT }}/plan.md` and `{% if OPEN %}a{% endif %} b`.",
        defs(),
      ].join("\n"),
    );
    expect(undefinedNames()).toEqual([]);
  });

  it("ignores paths, commands, lower-case literals and fenced or raw text", () => {
    write(
      "prompts/top/initial/alpha.md",
      [
        "Run `bun test`, `git rev-parse HEAD` and `--frozen-lockfile`.",
        "Edit `src/plan.md`, `README.md`, `$HOME` and `{{ task_path }}`.",
        "Answer `approve` with `followUps` in `goal_change`.",
        "```",
        "`FENCED`",
        "```",
        "<!-- `HIDDEN` -->",
        "{% raw %}`RAW`{% endraw %}",
        defs(),
      ].join("\n"),
    );
    expect(undefinedNames()).toEqual([]);
  });

  it("passes upper-case literals only when the tree lists them", () => {
    write(
      "prompts/top/initial/alpha.md",
      `No \`TODO\`, a \`YAML\` block, a \`CSV\` file.\n${defs()}`,
    );
    expect(undefinedNames({ literalNames: new Set() })).toEqual([
      "top/initial/alpha.md CSV",
      "top/initial/alpha.md TODO",
      "top/initial/alpha.md YAML",
    ]);
    expect(
      undefinedNames({ literalNames: new Set(["TODO", "YAML", "CSV"]) }),
    ).toEqual([]);
    write("config/prompt-literal-names.json", '["TODO", "YAML", "CSV"]');
    expect(nameProblems(root)).toEqual([]);
  });

  it("leaves an exempt unmigrated chain alone", () => {
    write(
      "prompts/top/initial/alpha.md",
      `{% include 'output/body' %}\n${defs()}`,
    );
    write("prompts/include/output/body.md", "Merge in `W`.\n");
    const layers = [{ dir: path.join(root, "prompts") }];
    const library = canonicalPromptLibrary(layers);
    const model = buildPromptContractModel({ layers, library });
    // Fixture tops have no shipped base, so mark the root exempt directly.
    const findings: PromptContractFinding[] = [];
    proseFindings(
      { ...model, exempt: new Set(["top/initial/alpha"]) },
      { layers, library },
      findings,
      new Set(),
    );
    expect(findings).toEqual([]);
  });

  it("passes the shipped prompt trees", () => {
    expect(nameProblems(packageRoot)).toEqual([]);
  });
});
