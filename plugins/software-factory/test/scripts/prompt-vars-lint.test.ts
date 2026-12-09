import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  descriptorProblems,
  promptVariablesProblems,
} from "../../scripts/prompt-vars-lint.js";
import {
  PROMPT_VARIABLES,
  type PromptVariablesPage,
} from "../../src/kernel/prompt-vars-pages.js";
import { makeTmp } from "../helpers/tmp.js";

function rootWithPrompts(files: Record<string, string>): string {
  const root = makeTmp("factory-prompt-vars-lint-");
  fs.mkdirSync(path.join(root, "src", "kernel"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "src", "kernel", "prompt-vars-pages.ts"),
    "",
  );
  fs.mkdirSync(path.join(root, "prompts"), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, "prompts", name), text);
  }
  return root;
}

describe("promptVariablesProblems", () => {
  it("is silent on a tree without prompts", () => {
    expect(promptVariablesProblems(makeTmp("factory-no-prompts-"))).toEqual([]);
  });

  it("is silent on a fixture tree whose prompts carry no descriptor", () => {
    const root = makeTmp("factory-no-descriptor-");
    fs.mkdirSync(path.join(root, "prompts"), { recursive: true });
    fs.writeFileSync(path.join(root, "prompts", "role.md"), "text\n");
    expect(promptVariablesProblems(root)).toEqual([]);
  });

  it("flags a stale reference, a page without its template and an undocumented template", () => {
    const root = rootWithPrompts({
      "VARIABLES.md": "hand edited\n",
      "stray.md": "no page names me\n",
    });
    const problems = promptVariablesProblems(root);
    expect(problems).toContain(
      "prompt variables lint: prompts/VARIABLES.md is generated and out of date: run `bun bin/factory.ts variables --out prompts/VARIABLES.md`",
    );
    expect(problems).toContain(
      `prompt variables lint: page names template "${PROMPT_VARIABLES[0]!.file}" that does not exist`,
    );
    expect(problems).toContain(
      'prompt variables lint: template "stray.md" is neither documented on a page nor included by a documented template; add a page to PROMPT_VARIABLES',
    );
  });
});

function promptsDirWith(files: Record<string, string>): string {
  const dir = makeTmp("factory-descriptor-");
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

const PREFIX = "prompt variables lint:";

describe("descriptorProblems", () => {
  const dir = promptsDirWith({
    "review.md": '{% include "{{ author }}-body" %}{{ common }}\n',
    "a-body.md": "{{ a_var }}\n",
    "b-body.md": "{{ b_var }}\n",
    "plain.md": "{{ x }}\n",
  });
  const review: PromptVariablesPage = {
    file: "review.md",
    prompt: "review",
    variables: { common: "shared", author: "the reviewer variant's author" },
  };
  const authorA: PromptVariablesPage = {
    file: "a-body.md",
    prompt: "review",
    author: "a",
    variables: { a_var: "a" },
  };
  const authorB: PromptVariablesPage = {
    file: "b-body.md",
    prompt: "review",
    author: "b",
    variables: { b_var: "b" },
  };
  const plain: PromptVariablesPage = {
    file: "plain.md",
    prompt: "plain",
    variables: { x: "x" },
  };

  it("is silent when documented variables equal the rendered placeholders", () => {
    expect(descriptorProblems(dir, [review, authorA, authorB, plain])).toEqual(
      [],
    );
  });

  it("flags a documented variable the template never renders", () => {
    const stale = { ...plain, variables: { x: "x", ghost: "gone" } };
    expect(descriptorProblems(dir, [review, authorA, authorB, stale])).toEqual([
      `${PREFIX} plain documents "ghost" but never renders it`,
    ]);
  });

  it("flags a rendered variable no page documents", () => {
    const bare = { ...plain, variables: {} };
    expect(descriptorProblems(dir, [review, authorA, authorB, bare])).toEqual([
      `${PREFIX} plain renders "x" but does not document it`,
    ]);
  });

  it("flags a variable documented twice across one prompt's pages", () => {
    const again = { ...plain, file: "plain-again.md" };
    expect(
      descriptorProblems(dir, [review, authorA, authorB, plain, again]),
    ).toContain(`${PREFIX} plain documents a variable twice across its pages`);
  });

  it("checks each author variant against its own pages", () => {
    const undocumented = { ...authorB, variables: {} };
    expect(
      descriptorProblems(dir, [review, authorA, undocumented, plain]),
    ).toEqual([
      `${PREFIX} review (author: b) renders "b_var" but does not document it`,
    ]);
  });
});
