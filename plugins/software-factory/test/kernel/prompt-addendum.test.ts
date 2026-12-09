import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { promptProblems } from "../../scripts/prompt-lint.js";
import { loadPromptLibrary, loadPrompts } from "../../src/kernel/prompts.js";
import type { ProcessConfig, RunConfig } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { TEST_ARCHITECTURE, TEST_BOUNDARY } from "./helpers.js";

let root: string;

beforeEach(() => {
  root = makeTmp("factory-prompt-addendum-");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeUnder(base: string, relative: string, text: string): void {
  const file = path.join(base, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function library(overrideDirs: string[]): ReturnType<typeof loadPromptLibrary> {
  return loadPromptLibrary({
    builtinDir: path.join(root, "builtin"),
    overrideDirs,
  });
}

describe("prompt addenda", () => {
  it("appends an addendum at the end of the base template", () => {
    writeUnder(root, "builtin/include/rules/widget.md", "Base rules.\n");
    writeUnder(root, "repo/include/rules/widget.addendum.md", "Repo rules.\n");

    const lib = library([path.join(root, "repo")]);
    expect(lib.render("include/rules/widget", {})).toBe(
      "Base rules.\n\nRepo rules.\n",
    );
  });

  it("inserts the addenda at the addendum marker", () => {
    writeUnder(
      root,
      "builtin/include/rules/widget.md",
      "Before\n{% addendum %}\nAfter\n",
    );
    writeUnder(root, "repo/include/rules/widget.addendum.md", "Inserted.");

    const lib = library([path.join(root, "repo")]);
    expect(lib.render("include/rules/widget", {})).toBe(
      "Before\nInserted.\nAfter\n",
    );
  });

  it("stacks addenda across layers least specific first", () => {
    writeUnder(root, "builtin/include/rules/widget.md", "Base");
    writeUnder(root, "repo/include/rules/widget.addendum.md", "Repo addendum");
    writeUnder(root, "run/include/rules/widget.addendum.md", "Run addendum");

    const lib = library([path.join(root, "run"), path.join(root, "repo")]);
    expect(lib.render("include/rules/widget", {})).toBe(
      "Base\n\nRepo addendum\n\nRun addendum",
    );
  });

  it("drops lower-layer addenda below a full replacement", () => {
    writeUnder(root, "builtin/include/rules/widget.md", "Base");
    writeUnder(
      root,
      "builtin/include/rules/widget.addendum.md",
      "Builtin addendum",
    );
    writeUnder(root, "repo/include/rules/widget.md", "Replacement");

    const lib = library([path.join(root, "repo")]);
    expect(lib.render("include/rules/widget", {})).toBe("Replacement");
  });

  it("keeps the preset calibration appending identically as a run addendum", () => {
    const process = {
      taskTypes: {},
      flows: {},
      boundary: TEST_BOUNDARY,
      architecture: TEST_ARCHITECTURE,
      reminders: 1,
      calibration: "DEFAULT",
      presets: { custom: { calibration: "CUSTOM" } },
    } as ProcessConfig;
    const run = { preset: "custom" } as RunConfig;
    const lib = loadPrompts(process, root, { run });
    expect(lib.render("include/rules/calibration", {})).toBe(
      "DEFAULT\n\nCUSTOM",
    );

    const emptyBase = loadPrompts(
      { ...process, calibration: "" },
      root,
      { run },
    );
    expect(emptyBase.render("include/rules/calibration", {})).toBe("CUSTOM");
  });

  it("flags an addendum whose base exists in no layer", () => {
    writeUnder(root, "prompts/top/agent/role.md", "A role prompt.\n");
    writeUnder(
      root,
      "prompts/include/rules/ghost.addendum.md",
      "Nowhere to attach.\n",
    );

    expect(promptProblems(root)).toContain(
      'prompt lint: orphan addendum "prompts/include/rules/ghost.addendum.md" has no base template "include/rules/ghost" in any layer',
    );
  });

  it("flags a base carrying more than one addendum marker", () => {
    writeUnder(
      root,
      "prompts/top/agent/role.md",
      "First {% addendum %} then {%- addendum -%} again.\n",
    );

    expect(promptProblems(root)).toContain(
      "prompt lint: prompts/top/agent/role.md has 2 {% addendum %} markers; a template may place its addenda at most once",
    );
  });
});
