import { describe, expect, it } from "bun:test";
import path from "node:path";
import { gateScratchDirs } from "../../src/kernel/gate-command.js";

function scratchDirs(...values: string[]): string[] {
  return gateScratchDirs(values.map((value) => ({ env: { TMPDIR: value } })));
}

describe("gateScratchDirs guard", () => {
  it.each<[string, string]>([
    ["an empty value", ""],
    ["an absolute value", path.resolve("outside-scratch")],
    ["a parent value", ".."],
    ["an escaping value", "../outside"],
    ["an escaping value behind a nested segment", "nested/../../outside"],
    ["the worktree root", "."],
    ["the worktree root with a trailing separator", "./"],
    ["the worktree root reached through a nested segment", "nested/.."],
    [
      "the worktree root reached through a nested segment and trailing separator",
      "nested/../",
    ],
  ])("yields no scratch dir for %s", (_label, value) => {
    expect(scratchDirs(value)).toEqual([]);
  });

  it("keeps a relative subdirectory as written", () => {
    expect(scratchDirs(".cache/gate")).toEqual([".cache/gate"]);
  });
});
