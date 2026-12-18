import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { firstAskFragment, loadPrompts } from "../../src/kernel/prompts.js";
import type { RunConfig } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { processConfig } from "./helpers.js";

/** A repo whose overlay supplies the only template the render reads. */
function libraryWithTemplate(template: string) {
  const repo = makeTmp("factory-prompt-defaults-");
  const dir = path.join(repo, ".factory", "prompts", "top", "initial");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "handoff.md"), template);
  return loadPrompts(processConfig(), repo, { run: {} as RunConfig });
}

describe("launch-wide prompt defaults", () => {
  it("defaults the checks handoff when a render has no checks record", () => {
    const lib = libraryWithTemplate(
      "{{checks_result}}|{{checks_tree}}|{{checks_log}}",
    );
    expect(lib.render("handoff", {})).toBe("no checks run|unknown|unknown");
  });

  it("renders a review with no base record as `not recorded`, never as green", () => {
    const lib = libraryWithTemplate("{{base_gates}}");
    const rendered = lib.render("handoff", {});
    expect(rendered).toStartWith("not recorded");
  });

  it("lets a turn's variable beat the default", () => {
    const lib = libraryWithTemplate("{{checks_result}}");
    expect(lib.render("handoff", { checks_result: "green" })).toBe("green");
  });
});

const RESUMED_PM_VARS = {
  iteration: "2",
  intent_path: ".factory/intents/resumed-pm.md",
  plans: "tighten the resumed PM handoff",
  plan_diff: "--- a/plan.md\n+++ b/plan.md",
  tasks_dir: ".factory/tasks/resumed-pm-fixture",
  pack_path: ".factory/packs/resumed-pm-fixture.md",
  existing_tasks: "01-first.md\n02-second.md",
  task_changes: "changed:\n- 01-first.md (status was pending)",
  repair: "none",
  steers: "keep the pack line honest",
  holds_dir: ".factory/holds/resumed-pm",
  stalls: "1",
  concerns: "none",
  plan_checks: "green",
  epic: "",
  epic_scoped: "false",
  pm_edit_rules: "",
  outcome_path: ".factory/outcomes/resumed-pm.yaml",
} as const;

function renderResumedPm(
  overrides: Partial<Record<keyof typeof RESUMED_PM_VARS, string>> = {},
) {
  const repo = makeTmp("factory-resumed-pm-");
  const lib = loadPrompts(processConfig(), repo, { run: {} as RunConfig });
  const vars = { ...RESUMED_PM_VARS, ...overrides };
  return {
    rendered: lib.render(firstAskFragment(lib, "pm", true), vars),
    vars,
  };
}

function lineWith(rendered: string, needle: string): string {
  const line = rendered
    .split("\n")
    .find((candidate) => candidate.includes(needle));
  if (line === undefined)
    throw new Error(`No rendered line contains ${needle}`);
  return line;
}

describe("resumed PM pack line", () => {
  it("puts the context pack on its own line after the tasks directory", () => {
    const { rendered } = renderResumedPm();
    const tasksLine = lineWith(rendered, "- tasks directory:");
    const packLine = lineWith(
      rendered,
      "- context pack (full lists and history):",
    );
    expect(rendered).toContain(`${tasksLine}\n${packLine}`);
  });

  it("omits the pack line and keeps task changes directly after the tasks directory", () => {
    const { rendered } = renderResumedPm({ pack_path: "" });
    expect(rendered).not.toMatch(/context[-\s]?pack/i);
    const tasksLine = lineWith(rendered, "- tasks directory:");
    const taskChangesLine = lineWith(
      rendered,
      "- task changes since the last accepted derive turn:",
    );
    expect(rendered).toContain(`${tasksLine}\n${taskChangesLine}`);
  });
});
