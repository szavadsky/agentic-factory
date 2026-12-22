import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { cleanup, expectLaunch, makeGoal } from "./e2e-helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

const WIDGET_REPAIR = [
  "Ask for the {{ DELIVERABLE }} at {{ OUTCOME_PATH }}.",
  "",
  "{%- comment -%}definitions{%- endcomment -%}",
  "- `DELIVERABLE` = `{{ deliverable }}`",
  "- `OUTCOME_PATH` = `{{ outcome_path }}`",
  "{%- comment -%}enddefinitions{%- endcomment -%}",
  "",
].join("\n");

describe("repair config", () => {
  repairConfigPart1();
  repairConfigPart2();
});

function repairConfigPart1() {
  it("renders the template a step names and names that step's deliverable", async () => {
    const goal = makeGoal({
      classYaml: null,
      processYaml: [
        "boundary:",
        "  front: { prompt: front, alias: pm, repairPrompt: widget-repair, deliverable: widgets }",
        "",
      ].join("\n"),
    });
    try {
      goal.repo.writeFile(
        ".factory/prompts/top/messages/widget-repair.md",
        WIDGET_REPAIR,
      );
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req) => fakeTurnResult(req, { text: "nothing" }));
      harness.script((req) => fakeTurnResult(req, { text: "still nothing" }));

      await expectLaunch(1, goal.repo, harness);

      expect(harness.calls).toHaveLength(2);
      expect(promptWithFolder(harness.calls[1]!)).toContain(
        "Ask for the widgets at",
      );
      const summary = fs.readFileSync(
        path.join(goal.goalDir, "iterations/1/summary.md"),
        "utf8",
      );
      expect(summary).toContain("missing deliverable: widgets");
    } finally {
      cleanup(goal);
    }
  }, 60_000);
}

function repairConfigPart2() {
  it("renders the process default template when a step names none", async () => {
    const goal = makeGoal({
      classYaml: null,
      processYaml: "repairPrompt: widget-repair\n",
    });
    try {
      goal.repo.writeFile(
        ".factory/prompts/top/messages/widget-repair.md",
        WIDGET_REPAIR,
      );
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req) => fakeTurnResult(req, { text: "nothing" }));
      harness.script((req) => fakeTurnResult(req, { text: "still nothing" }));

      await expectLaunch(1, goal.repo, harness);

      expect(harness.calls).toHaveLength(2);
      expect(promptWithFolder(harness.calls[1]!)).toContain(
        "Ask for the class, task, and pack at",
      );
    } finally {
      cleanup(goal);
    }
  }, 60_000);
}
