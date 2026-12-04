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

function renderReviewer(lastCall: "true" | "false"): string {
  const lib = loadPrompts(processConfig(), os.tmpdir(), {
    run: {} as RunConfig,
  });
  return lib.render("reviewer", {
    ...BASE_VARS,
    round: lastCall === "true" ? "3" : "1",
    last_call: lastCall,
  });
}

describe("implementer review last call", () => {
  it("weights the last call toward net-positive acceptance with exhaustive reject criteria", () => {
    const rendered = renderReviewer("true");
    expect(rendered).toContain(
      "This is the last call: no next round, `changes` is refused.",
    );
    expect(rendered).toContain(
      "`approve`: ship a significant net positive even if requirements are not fully delivered; record every gap as a named follow-up-actionable concern for a follow-up task.",
    );
    expect(rendered).toContain(
      "`reject`: park, keeping the branch; reject only on regression, major approach rework, or blocking defects.",
    );
    expect(rendered).not.toContain(
      "- `changes`: actionable findings for the next round.",
    );
  });

  it("leaves non-last rounds byte-identical", () => {
    const rendered = renderReviewer("false");
    expect(rendered).toContain(
      [
        "### Decision",
        "",
        "- `approve`: no blocking defect; done-when met.",
        "- `changes`: actionable findings for the next round.",
        "- `reject`: the diff must not merge — a failing check you ran, a security defect, a broken dependent interface, or code to throw away.",
        "- Do not manufacture findings; approving is normal when the work is net positive.",
      ].join("\n"),
    );
    expect(rendered).not.toContain("This is the last call");
    expect(rendered).not.toContain("significant net positive");
    expect(rendered).not.toContain("reject only on");
    expect(rendered).not.toContain("follow-up-actionable");
  });
});
