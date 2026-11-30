import { describe, expect, it } from "bun:test";
import { renderPromptVariables } from "../../src/kernel/prompt-vars.js";

describe("prompt variables reference", () => {
  it("has no padded columns", () => {
    expect(
      renderPromptVariables()
        .split("\n")
        .filter((line) => line.startsWith("|")),
    ).toEqual([]);
  });
});
