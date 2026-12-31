import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import path from "node:path";
import { derivePurityProblems } from "../../scripts/derive-purity-lint.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";

let root: string;

beforeEach(() => {
  root = makeTmp("factory-derive-purity-lint-");
});

afterEach(() => {
  removeTreeSync(root);
});

describe("derive-purity-lint", () => {
  it("accepts pure derive modules and type-only imports from forbidden layers", () => {
    writeTmpFile(
      root,
      "src/kernel/gates.ts",
      "export type Gate = { id: string };\n",
    );
    writeTmpFile(
      root,
      "src/kernel/prompts.ts",
      "export type Prompt = { id: string };\n",
    );
    writeTmpFile(
      root,
      "src/kernel/store.ts",
      "export type Store = { dir: string };\n",
    );
    writeTmpFile(
      root,
      "src/core/git/exec.ts",
      "export type GitOut = string;\n",
    );
    writeTmpFile(root, "src/kernel/pure.ts", "export const ok = true;\n");
    writeTmpFile(
      root,
      "src/kernel/derive.ts",
      [
        'import type { Gate } from "./gates.js";',
        'import { type Prompt } from "./prompts.js";',
        'export type { Store } from "./store.js";',
        'import type { GitOut } from "../core/git/exec.js";',
        'export { ok } from "./pure.js";',
        "export type Bundle = [Gate, Prompt, GitOut];",
      ].join("\n"),
    );

    expect(derivePurityProblems(root)).toEqual([]);
  });

  it("reports direct value imports of gates, prompts, store and git", () => {
    writeTmpFile(
      root,
      "src/kernel/gates.ts",
      "export const runGate = () => 1;\n",
    );
    writeTmpFile(
      root,
      "src/kernel/prompts-library.ts",
      "export const loadPrompt = () => 1;\n",
    );
    writeTmpFile(
      root,
      "src/kernel/store/folder.ts",
      "export const readStore = () => 1;\n",
    );
    writeTmpFile(root, "src/core/git/exec.ts", "export const git = () => 1;\n");
    writeTmpFile(
      root,
      "src/kernel/derive-task-facts.ts",
      [
        'import { runGate } from "./gates.js";',
        'import { loadPrompt } from "./prompts-library.js";',
        'import { readStore } from "./store/folder.js";',
        'import { git } from "../core/git/exec.js";',
        "export const used = [runGate, loadPrompt, readStore, git];",
      ].join("\n"),
    );

    const problems = derivePurityProblems(root);
    expect(problems).toHaveLength(4);
    expect(problems).toContain(
      "derive purity lint: gates reached via src/kernel/derive-task-facts.ts -> src/kernel/gates.ts",
    );
    expect(problems).toContain(
      "derive purity lint: prompts reached via src/kernel/derive-task-facts.ts -> src/kernel/prompts-library.ts",
    );
    expect(problems).toContain(
      "derive purity lint: store reached via src/kernel/derive-task-facts.ts -> src/kernel/store/folder.ts",
    );
    expect(problems).toContain(
      "derive purity lint: git reached via src/kernel/derive-task-facts.ts -> src/core/git/exec.ts",
    );
  });

  it("reports transitive value imports, value re-exports and dynamic imports", () => {
    writeTmpFile(
      root,
      "src/kernel/store.ts",
      "export const recordPath = () => 'x';\n",
    );
    writeTmpFile(
      root,
      "src/kernel/prompts.ts",
      "export const render = () => 'p';\n",
    );
    writeTmpFile(
      root,
      "src/kernel/qa.ts",
      'export { recordPath } from "./store.js";\n',
    );
    writeTmpFile(
      root,
      "src/kernel/derive/state.ts",
      [
        'import { recordPath } from "../qa.js";',
        'export const load = () => import("../prompts.js");',
        "export const use = recordPath;",
      ].join("\n"),
    );

    const problems = derivePurityProblems(root);
    expect(problems).toContain(
      "derive purity lint: store reached via src/kernel/derive/state.ts -> src/kernel/qa.ts -> src/kernel/store.ts",
    );
    expect(problems).toContain(
      "derive purity lint: prompts reached via src/kernel/derive/state.ts -> src/kernel/prompts.ts",
    );
  });

  it("passes on this package", () => {
    expect(
      derivePurityProblems(path.resolve(import.meta.dir, "../..")),
    ).toEqual([]);
  });
});
