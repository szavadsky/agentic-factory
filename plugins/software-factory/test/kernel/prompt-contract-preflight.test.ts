import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { statusGoal } from "../../src/cli/commands/goal.js";
import { runGoal } from "../../src/kernel/launch.js";
import { preflight } from "../../src/kernel/preflight.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { testPriceSource } from "../helpers/price-source.js";
import { doneHarness, makeGoal } from "./e2e-helpers.js";
import {
  preflightFixture,
  preflightRefusal,
  promptFindings,
  RUN_HEAD_NO_HIGHEST,
  writeOverlay,
} from "./preflight-helpers.js";

const VALID_TOP = [
  "Do TASKFILE in W.",
  "{%- comment -%}definitions{%- endcomment -%}",
  "- `TASKFILE` = `{{ task_path }}`",
  "- `W` = `{{ worktree }}`",
  "{%- comment -%}enddefinitions{%- endcomment -%}",
  "",
].join("\n");

describe("prompt contract in launch preflight", () => {
  it("passes a valid overlay top that keeps a final definitions block", async () => {
    const f = await preflightFixture();
    writeOverlay(f.repo.dir, "prompts/top/initial/implementer.md", VALID_TOP);
    f.repo.commit("valid prompt overlay");
    expect(await preflight(f.input)).toBeDefined();
  });

  it.each([
    [
      "a missing include",
      "Base rule.\n{% if true %}{% include 'rules/absent-partial' %}{% endif %}\n",
      "rules/absent-partial",
    ],
    ["an undefined variable", "{{ no_such_variable }}\n", "no_such_variable"],
  ])(
    "names the include with %s that breaks a required top, not the top",
    async (_label, text, needle) => {
      const f = await preflightFixture();
      const file = writeOverlay(
        f.repo.dir,
        "prompts/include/rules/calibration.md",
        text,
      );
      f.repo.commit("unrenderable include");
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          file,
          key: "required-prompt",
          message: expect.stringContaining(needle),
        }),
      );
    },
  );

  it("renders an overlay field file with the launch defaults so project_type resolves", async () => {
    const f = await preflightFixture();
    writeOverlay(
      f.repo.dir,
      "prompts/include/fields/task/slug.md",
      "Slug for {{ project_type }}.\n",
    );
    f.repo.commit("field overlay with project_type");
    expect(await preflight(f.input)).toBeDefined();
  });

  it("yields a field-bijection finding for an empty field overlay, naming the overlay file", async () => {
    const f = await preflightFixture();
    const file = writeOverlay(
      f.repo.dir,
      "prompts/include/fields/task/slug.md",
      " \n\t\n",
    );
    f.repo.commit("empty field overlay");
    expect(await promptFindings(f.input)).toContainEqual(
      expect.objectContaining({ file, key: "field-bijection" }),
    );
  });

  it("rechecks an overlay whose content changed while size and mtime did not", async () => {
    const f = await preflightFixture();
    const relative = "prompts/include/fields/task/slug.md";
    const pinned = new Date("2026-01-01T00:00:00Z");
    // Uncommitted on purpose: preflight reads the working tree, and git's stat
    // match can miss an equal-size, same-mtime rewrite, leaving nothing to commit.
    const write = (variable: string): string => {
      const file = writeOverlay(
        f.repo.dir,
        relative,
        `Slug for {{ ${variable} }}.\n`,
      );
      fs.utimesSync(file, pinned, pinned);
      return file;
    };
    write("project_type");
    expect(await preflight(f.input)).toBeDefined();
    const file = write("project_typo");
    expect(await promptFindings(f.input)).toContainEqual(
      expect.objectContaining({ file, key: "field-bijection" }),
    );
  });

  it.each(["resumed", "resumed-denovo"])(
    "refuses a %s top a required role cannot render",
    async (variant) => {
      const f = await preflightFixture();
      const file = writeOverlay(
        f.repo.dir,
        `prompts/top/${variant}/implementer.md`,
        "{% if %}\n",
      );
      f.repo.commit("unparseable variant top");
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({ file, key: "required-prompt" }),
      );
    },
  );

  it("refuses every unrenderable role top the launch needs as a launch finding, naming each", async () => {
    const f = await preflightFixture();
    const files = [
      "implementer",
      "review-architect",
      "architect-review-return",
      "subarchitect",
      "decider",
      "front-type",
      "subarchitect-host",
      "subarchitect-agent",
    ].map((prompt) =>
      writeOverlay(
        f.repo.dir,
        `prompts/top/initial/${prompt}.md`,
        "Do {{ no_such_variable }}.\n",
      ),
    );
    f.repo.commit("unrenderable tops");
    const err = await preflightRefusal(f.input);
    for (const file of files) {
      expect(err.findings).toContainEqual(
        expect.objectContaining({ file, key: "required-prompt" }),
      );
    }
    expect(err.findings.every((finding) => !finding.scope)).toBe(true);
  });

  it("only warns on broken tops the process config turns off", async () => {
    const f = await preflightFixture(
      undefined,
      undefined,
      "architecture:\n  architectReturn: never\nhierarchy:\n  depth: 1\n",
    );
    const files = [
      "architect-review-return",
      "subarchitect",
      "subarchitect-host",
      "subarchitect-agent",
    ].map((prompt) =>
      writeOverlay(
        f.repo.dir,
        `prompts/top/initial/${prompt}.md`,
        "Do {{ no_such_variable }}.\n",
      ),
    );
    f.repo.commit("unrenderable unused tops");
    const findings = await promptFindings(f.input);
    for (const file of files) {
      expect(findings).toContainEqual(
        expect.objectContaining({ file, scope: "prompt-contract" }),
      );
    }
  });

  it("warns on a broken top no configured step renders", async () => {
    const f = await preflightFixture();
    const file = writeOverlay(
      f.repo.dir,
      "prompts/top/initial/nobody.md",
      "{% if %}\n",
    );
    f.repo.commit("unused broken top");
    expect(await promptFindings(f.input)).toContainEqual(
      expect.objectContaining({ file, key: "syntax" }),
    );
  });

  // Root reads any file, and Windows ignores the mode bits.
  const canDropRead = process.platform !== "win32" && process.getuid?.() !== 0;

  it.skipIf(!canDropRead)(
    "refuses an unreadable top of a required role, naming it",
    async () => {
      const f = await preflightFixture();
      const file = writeOverlay(
        f.repo.dir,
        "prompts/top/initial/implementer.md",
        VALID_TOP,
      );
      try {
        f.repo.commit("overlay top");
        fs.chmodSync(file, 0o000);
        const err = await preflightRefusal(f.input);
        expect(err.findings).toContainEqual(
          expect.objectContaining({ file, key: "required-prompt" }),
        );
      } finally {
        fs.chmodSync(file, 0o644);
        f.repo.cleanup();
      }
    },
  );

  it.skipIf(!canDropRead)(
    "warns on an unreadable field file, naming it",
    async () => {
      const f = await preflightFixture();
      const file = writeOverlay(
        f.repo.dir,
        "prompts/include/fields/task/slug.md",
        "Slug.\n",
      );
      try {
        f.repo.commit("overlay field");
        fs.chmodSync(file, 0o000);
        expect(await promptFindings(f.input)).toContainEqual(
          expect.objectContaining({ file, scope: "prompt-contract" }),
        );
      } finally {
        fs.chmodSync(file, 0o644);
        f.repo.cleanup();
      }
    },
  );

  it("launches with prompt findings, showing them in status and the omitted field on each turn record", async () => {
    const goal = makeGoal();
    const priceSource = testPriceSource(goal.repo.dir);
    const top = writeOverlay(
      goal.repo.dir,
      "prompts/top/initial/implementer.md",
      "Broken prompt without a definitions block {{ task_path }}\n",
    );
    const field = writeOverlay(
      goal.repo.dir,
      "prompts/include/fields/task/slug.md",
      "Broken field description {{ nope }}\n",
    );
    goal.repo.commit("broken prompt overlays");
    const result = await runGoal({
      repo: goal.repo.dir,
      goal: "demo",
      iterations: 1,
      harnesses: { fake: doneHarness() },
      priceSource,
    });
    expect(result.stop).toBe("done");
    const status = await statusGoal(goal.repo.dir, "demo", { priceSource });
    for (const [file, rule] of [
      [top, "definitions-block"],
      [field, "field-bijection"],
    ] as const) {
      expect(status.preflightWarnings).toContainEqual(
        expect.stringContaining(`${file}: ${rule}`),
      );
    }
    const turns = (
      await createFolderStore(
        goal.goalDir,
        undefined,
        {},
        undefined,
        goal.recordsDir,
      ).listRecords()
    ).filter((record) => record.actor === "agent");
    expect(turns.length).toBeGreaterThan(0);
    for (const turn of turns) {
      expect(turn.undescribedFields).toEqual(["include/fields/task/slug.md"]);
    }
  });
});

/** Each configurable prompt key naming a prompt no layer has. */
const TYPOS = `boundary:
  pm: { prompt: pm-typo, alias: pm }
flows:
  implement-review:
    steps:
      - id: implement
        prompt: implementor
        alias: implementer
        repairPrompt: repair-typo
        unfinishedPrompt: unfinished-typo
`;

describe("a prompt no layer has in launch preflight", () => {
  it.each([
    ["without an overlay", undefined],
    ["with an overlay", "prompts/include/rules/calibration.md"],
  ])(
    "refuses %s, naming the process file, step and prompt",
    async (_, overlay) => {
      const f = await preflightFixture(undefined, undefined, TYPOS);
      if (overlay !== undefined) {
        writeOverlay(f.repo.dir, overlay, "Be careful.\n");
        f.repo.commit("unrelated prompt overlay");
      }
      const err = await preflightRefusal(f.input);
      const file = path.join(f.repo.dir, ".factory/process.yaml");
      expect(
        err.findings.filter((finding) => finding.key === "required-prompt"),
      ).toEqual(
        [
          ['boundary step "pm"', "pm-typo"],
          ['flow "implement-review" step "implement"', "implementor"],
          ['flow "implement-review" step "implement"', "repair-typo"],
          ['flow "implement-review" step "implement"', "unfinished-typo"],
        ].map(([ref, prompt]) => ({
          file,
          key: "required-prompt",
          message: `${ref}: prompt "${prompt}" cannot be rendered: Prompt fragment "${prompt}" not found`,
        })),
      );
    },
  );

  it("launches the shipped config without a finding", async () => {
    const f = await preflightFixture();
    expect(await promptFindings(f.input)).toEqual([]);
  });

  it("finds a prompt under top/messages or named by identity without an overlay", async () => {
    const f = await preflightFixture(
      undefined,
      undefined,
      `boundary:
  pm: { prompt: resume, alias: pm }
  steward: { prompt: top/initial/steward.md, alias: steward }
`,
    );
    expect(await promptFindings(f.input)).toEqual([]);
  });
});

describe("prompt budgets in launch preflight", () => {
  it("warns when an overlay pushes a shipped top over budget, naming its share", async () => {
    const f = await preflightFixture();
    writeOverlay(
      f.repo.dir,
      "prompts/top/initial/implementer.addendum.md",
      "x".repeat(50_000),
    );
    f.repo.commit("oversized addendum");
    const over = (await promptFindings(f.input)).filter(
      (finding) => finding.key === "budget",
    );
    expect(over).toHaveLength(1);
    expect(over[0]!.message).toMatch(
      /top\/initial\/implementer is \d+ bytes.*share is \d+ bytes/,
    );
  });
});

describe("required-prompt refusal attribution", () => {
  it.each(["{% if broken %}", "Follow {{ no_such_variable }}."])(
    "attributes the preset calibration addendum %s to the run config",
    async (calibration) => {
      const f = await preflightFixture(
        `${RUN_HEAD_NO_HIGHEST}preset: custom\n`,
        undefined,
        `presets:\n  custom:\n    calibration: "${calibration}"\n`,
      );
      const err = await preflightRefusal(f.input);
      const named = err.findings
        .filter((finding) => finding.key === "required-prompt")
        .map((finding) => finding.file);
      expect(new Set(named)).toEqual(
        new Set([path.join(f.repo.dir, ".factory", "run.yaml")]),
      );
    },
  );

  it.each([
    "Add {{ no_such_variable }}.\n",
    "{% include 'rules/absent-x' %}\n",
  ])(
    "names the overlay addendum %j that breaks a shipped top, not the top",
    async (text) => {
      const f = await preflightFixture();
      const file = writeOverlay(
        f.repo.dir,
        "prompts/top/initial/implementer.addendum.md",
        text,
      );
      f.repo.commit("unrenderable addendum");
      const err = await preflightRefusal(f.input);
      const named = err.findings
        .filter((finding) => finding.key === "required-prompt")
        .map((finding) => finding.file);
      expect(new Set(named)).toEqual(new Set([file]));
    },
  );
});
