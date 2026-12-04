import { describe, expect, it } from "bun:test";
import os from "node:os";
import { loadPrompts } from "../../src/kernel/prompts.js";
import type { RunConfig } from "../../src/kernel/types.js";
import { processConfig } from "./helpers.js";

const BASE_VARS = {
  task_path: "/goal/tasks/alpha.md",
  worktree: "/worktrees/demo",
  base_hash: "abc1234",
  head_hash: "def5678",
  max_rounds: "3",
  prior_findings: "",
  upscope_ask: "",
  outcome_path: "/tmp/outcome.yaml",
};

function renderPrompt(
  prompt: "reviewer" | "adjudicator",
  vars: Record<string, string>,
): string {
  const lib = loadPrompts(processConfig(), os.tmpdir(), {
    run: {} as RunConfig,
  });
  return lib.render(prompt, {
    ...BASE_VARS,
    ...vars,
  });
}

function renderReviewer(lastCall: "true" | "false"): string {
  return renderPrompt("reviewer", {
    round: lastCall === "true" ? "3" : "1",
    last_call: lastCall,
  });
}

describe("implementer review round-aware dispositions", () => {
  it("renders last-call merge-or-park dispositions without non-last wording", () => {
    const rendered = renderReviewer("true");
    expect(rendered).toContain(
      [
        "### Decision",
        "",
        "This is the last call: no next round, `changes` is refused.",
        "",
        "- `approve`: merge, possibly with concerns, when net value is positive with no major bugs or regressions; record every gap as a named follow-up-actionable concern, never vague.",
        "- `reject`: park, keeping the branch, pending an architecture decision; summary names the decision needed.",
        "- Do not manufacture findings; approving is normal when the work is net positive.",
      ].join("\n"),
    );
    expect(rendered).not.toContain("- `changes`:");
    expect(rendered).not.toContain("ask for improvement");
    expect(rendered).not.toContain("every fixable defect goes here");
    expect(rendered).not.toContain(
      "failing checks, security defects, broken interfaces",
    );
    expect(rendered).not.toContain("throw away only");
    expect(rendered).not.toContain("nothing is reusable");
    expect(rendered).not.toContain("ship; no blocking defect, done-when met");
    expect(rendered).not.toContain("the diff must not merge");
  });

  it("renders non-last dispositions routing fixable defects to changes and rejecting only throwaway diffs", () => {
    const rendered = renderReviewer("false");
    expect(rendered).toContain(
      [
        "### Decision",
        "",
        "- `approve`: ship; no blocking defect, done-when met.",
        "- `changes`: ask for improvement; every fixable defect goes here (failing checks, security defects, broken interfaces).",
        "- `reject`: throw away only, when the direction is wrong and nothing is reusable.",
        "- Do not manufacture findings; approving is normal when the work is net positive.",
      ].join("\n"),
    );
    expect(rendered).not.toContain("This is the last call");
    expect(rendered).not.toContain("`changes` is refused");
    expect(rendered).not.toContain("merge, possibly with concerns");
    expect(rendered).not.toContain("net value is positive");
    expect(rendered).not.toContain("major bugs or regressions");
    expect(rendered).not.toContain("follow-up-actionable");
    expect(rendered).not.toContain("never vague");
    expect(rendered).not.toContain("pending an architecture decision");
    expect(rendered).not.toContain("decision needed");
    expect(rendered).not.toContain("the diff must not merge");
  });

  it("keeps the adjudicator reject wording unchanged", () => {
    const rendered = renderPrompt("adjudicator", {
      round: "1",
      findings: "1. check missing",
    });
    expect(rendered).toContain(
      "- `reject`: the diff must not merge — a failing check you ran, a security defect, a broken dependent interface, or code to throw away.",
    );
  });
});
