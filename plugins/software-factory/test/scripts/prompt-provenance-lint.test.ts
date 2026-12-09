import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import type { PromptInventory } from "../../scripts/prompt-inventory.js";
import { promptProblems } from "../../scripts/prompt-lint.js";
import { provenanceProblems } from "../../scripts/prompt-provenance-lint.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";

let root: string;

beforeEach(() => {
  root = makeTmp("factory-prompt-provenance-lint-");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function inventoryOf(
  entries: ReadonlyArray<{ file: string; text: string }>,
): PromptInventory {
  return {
    fragments: entries.map(({ file, text }) => ({
      name: file.replace(/\.md$/, ""),
      file,
      text,
      includes: [],
      variants: [],
    })),
  };
}

function sourceOf(entries: ReadonlyArray<{ file: string; text: string }>) {
  return [{ label: "prompts", inventory: inventoryOf(entries) }];
}

describe("provenanceProblems", () => {
  it("flags each provenance cue family with file and line", () => {
    const lines = [
      "The script renders the pack and you never write it.",
      "The script hands each epic's consult to a named subarchitect.",
      "The script sends your consult as a message.",
      "Do not rebase; the script commits the merge.",
      "Never rename a subarchitect; the script reaches it by that name.",
      "Wait for the script's consult.",
      "The kernel runs these commands in every task worktree.",
      "The kernel resolves it first.",
      "Put the numbered ask in the summary; the next implement turn reads it.",
      "You answer these next, in a return turn numbered with the findings.",
    ];
    const problems = provenanceProblems(
      sourceOf([{ file: "seed.md", text: `${lines.join("\n")}\n` }]),
      root,
    );

    expect(problems).toHaveLength(lines.length);
    lines.forEach((_, index) => {
      expect(problems[index]).toContain(`prompts/seed.md:${index + 1}`);
    });
    expect(problems[0]).toContain("script renders");
    expect(problems[5]).toContain("script's consult");
    expect(problems[6]).toContain("kernel runs");
    expect(problems[8]).toContain("next implement turn reads");
    expect(problems[9]).toContain("in a return turn");
  });

  it("passes load-bearing near-misses", () => {
    const text = [
      "Never write outside the worktree: the script rejects the turn on any change there.",
      "The kernel stopped instead of parking a task.",
      "Do not assume the kernel's stop was wrong.",
      "For the others it grants the next fix round.",
      "The outcome summary is the one brief the parent reads in its pack.",
      "## Return the full sections",
      "- Transcripts: locate by path, sample, cite the path, never read whole.",
      "",
    ].join("\n");

    expect(
      provenanceProblems(sourceOf([{ file: "kept.md", text }]), root),
    ).toEqual([]);
  });

  it("honours allowlist entries and reports stale ones", () => {
    writeTmpFile(
      root,
      "config/prompt-provenance-allowlist.json",
      JSON.stringify({
        "prompts/seed.md": "load-bearing in this fixture",
        "prompts/gone.md": "stale",
      }),
    );
    const problems = provenanceProblems(
      sourceOf([{ file: "seed.md", text: "The script renders the pack.\n" }]),
      root,
    );

    expect(problems).toEqual([
      'prompt provenance lint: stale allowlist entry "prompts/gone.md" in config/prompt-provenance-allowlist.json',
    ]);
  });

  it("reaches the lint gate through promptProblems", () => {
    writeTmpFile(root, "prompts/seed.md", "The kernel runs these commands.\n");

    const problems = promptProblems(root).filter((problem) =>
      problem.startsWith("prompt provenance lint:"),
    );

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("prompts/seed.md:1");
    expect(problems[0]).toContain("kernel runs");
  });
});
