import { describe, expect, it, setDefaultTimeout } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { statusGoal } from "../../src/cli/commands/goal.js";
import { runGoal } from "../../src/kernel/launch.js";
import { preflight } from "../../src/kernel/preflight.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { testPriceSource } from "../helpers/price-source.js";
import { cleanup, doneHarness, makeGoal } from "./e2e-helpers.js";
import {
  preflightFixture,
  preflightRefusal,
  RUN_HEAD_NO_HIGHEST,
} from "./preflight-helpers.js";

setDefaultTimeout(60_000);

function writeOverlay(repoDir: string, relative: string, text: string): string {
  const file = path.join(repoDir, ".factory", relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  return file;
}

/** The warnings preflight returns for a launch it lets through. */
async function promptFindings(input: Parameters<typeof preflight>[0]) {
  return (await preflight(input)).promptFindings ?? [];
}

const VALID_TOP = [
  "Do TASKFILE in W.",
  "{%- comment -%}definitions{%- endcomment -%}",
  "- `TASKFILE` = `{{ task_path }}`",
  "- `W` = `{{ worktree }}`",
  "{%- comment -%}enddefinitions{%- endcomment -%}",
  "",
].join("\n");

describe("prompt contract in launch preflight", () => {
  it("warns on an overlay top without a definitions block, naming its file", async () => {
    const f = await preflightFixture();
    try {
      const file = writeOverlay(
        f.repo.dir,
        "prompts/top/initial/implementer.md",
        "Broken prompt without a definitions block {{ task_path }}\n",
      );
      f.repo.commit("broken prompt overlay");
      expect(await promptFindings(f.input)).toContainEqual(
        expect.objectContaining({
          file,
          key: "definitions-block",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("renders every field file, warning on a broken overlay field file by name", async () => {
    const f = await preflightFixture();
    try {
      const file = writeOverlay(
        f.repo.dir,
        "prompts/include/fields/task/slug.md",
        "Broken field description {{ nope }}\n",
      );
      f.repo.commit("broken field overlay");
      expect(await promptFindings(f.input)).toContainEqual(
        expect.objectContaining({
          file,
          key: "field-bijection",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("passes a valid overlay top that keeps a final definitions block", async () => {
    const f = await preflightFixture();
    try {
      writeOverlay(f.repo.dir, "prompts/top/initial/implementer.md", VALID_TOP);
      f.repo.commit("valid prompt overlay");
      expect(await preflight(f.input)).toBeDefined();
    } finally {
      f.repo.cleanup();
    }
  });

  it("refuses a missing include that required prompts need, naming the overlay file", async () => {
    const f = await preflightFixture();
    try {
      const file = writeOverlay(
        f.repo.dir,
        "prompts/include/rules/calibration.md",
        "Base rule.\n{% if true %}{% include 'rules/absent-partial' %}{% endif %}\n",
      );
      f.repo.commit("missing include overlay");
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          file,
          key: "required-prompt",
          message: expect.stringContaining("rules/absent-partial"),
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("renders an overlay field file with the launch defaults so project_type resolves", async () => {
    const f = await preflightFixture();
    try {
      writeOverlay(
        f.repo.dir,
        "prompts/include/fields/task/slug.md",
        "Slug for {{ project_type }}.\n",
      );
      f.repo.commit("field overlay with project_type");
      expect(await preflight(f.input)).toBeDefined();
    } finally {
      f.repo.cleanup();
    }
  });

  it("rechecks an overlay whose content changed while size and mtime did not", async () => {
    const f = await preflightFixture();
    try {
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
    } finally {
      f.repo.cleanup();
    }
  });

  it("refuses a required role's top that cannot be rendered, naming it", async () => {
    const f = await preflightFixture();
    try {
      const file = writeOverlay(
        f.repo.dir,
        "prompts/top/initial/implementer.md",
        "Do {{ no_such_variable }}.\n",
      );
      f.repo.commit("unrenderable top");
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({ file, key: "required-prompt" }),
      );
      expect(err.findings.every((finding) => !finding.scope)).toBe(true);
    } finally {
      f.repo.cleanup();
    }
  });

  it("names the include that breaks a required top, not the top", async () => {
    const f = await preflightFixture();
    try {
      const file = writeOverlay(
        f.repo.dir,
        "prompts/include/rules/calibration.md",
        "{{ no_such_variable }}\n",
      );
      f.repo.commit("unrenderable include");
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({ file, key: "required-prompt" }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it.each(["resumed", "resumed-denovo"])(
    "refuses a %s top a required role cannot render",
    async (variant) => {
      const f = await preflightFixture();
      try {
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
      } finally {
        f.repo.cleanup();
      }
    },
  );

  it.each([
    "review-architect",
    "architect-review-return",
    "subarchitect",
    "decider",
    "front-type",
    "subarchitect-host",
    "subarchitect-agent",
  ])("refuses an unrenderable %s top, naming it", async (prompt) => {
    const f = await preflightFixture();
    try {
      const file = writeOverlay(
        f.repo.dir,
        `prompts/top/initial/${prompt}.md`,
        "Do {{ no_such_variable }}.\n",
      );
      f.repo.commit("unrenderable top");
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({ file, key: "required-prompt" }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it.each([
    ["architect-review-return", "architecture:\n  architectReturn: never\n"],
    ["subarchitect", "hierarchy:\n  depth: 1\n"],
    ["subarchitect-host", "hierarchy:\n  depth: 1\n"],
    ["subarchitect-agent", "hierarchy:\n  depth: 1\n"],
  ])(
    "only warns on a broken %s top the process config turns off",
    async (prompt, processYaml) => {
      const f = await preflightFixture(undefined, undefined, processYaml);
      try {
        const file = writeOverlay(
          f.repo.dir,
          `prompts/top/initial/${prompt}.md`,
          "Do {{ no_such_variable }}.\n",
        );
        f.repo.commit("unrenderable unused top");
        expect(await promptFindings(f.input)).toContainEqual(
          expect.objectContaining({ file, scope: "prompt-contract" }),
        );
      } finally {
        f.repo.cleanup();
      }
    },
  );

  it("warns on a broken top no configured step renders", async () => {
    const f = await preflightFixture();
    try {
      const file = writeOverlay(
        f.repo.dir,
        "prompts/top/initial/nobody.md",
        "{% if %}\n",
      );
      f.repo.commit("unused broken top");
      expect(await promptFindings(f.input)).toContainEqual(
        expect.objectContaining({ file, key: "syntax" }),
      );
    } finally {
      f.repo.cleanup();
    }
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
    try {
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
    } finally {
      cleanup(goal);
    }
  }, 60_000);
});

describe("prompt budgets in launch preflight", () => {
  it("warns when an overlay pushes a shipped top over budget, naming its share", async () => {
    const f = await preflightFixture();
    try {
      writeOverlay(
        f.repo.dir,
        "prompts/top/initial/implementer.addendum.md",
        "x".repeat(2000),
      );
      f.repo.commit("oversized addendum");
      const over = (await promptFindings(f.input)).filter(
        (finding) => finding.key === "budget",
      );
      expect(over).toHaveLength(1);
      const [, total, share, shipped] =
        /top\/initial\/implementer is (\d+) bytes.*share is (\d+) bytes.*render (\d+)/.exec(
          over[0]!.message,
        )!;
      expect(Number(share)).toBeGreaterThanOrEqual(2000);
      expect(Number(total) - Number(share)).toBe(Number(shipped));
    } finally {
      f.repo.cleanup();
    }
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
      try {
        const err = await preflightRefusal(f.input);
        const named = err.findings
          .filter((finding) => finding.key === "required-prompt")
          .map((finding) => finding.file);
        expect(new Set(named)).toEqual(
          new Set([path.join(f.repo.dir, ".factory", "run.yaml")]),
        );
      } finally {
        f.repo.cleanup();
      }
    },
  );

  it.each([
    "Add {{ no_such_variable }}.\n",
    "{% include 'rules/absent-x' %}\n",
  ])(
    "names the overlay addendum %j that breaks a shipped top, not the top",
    async (text) => {
      const f = await preflightFixture();
      try {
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
      } finally {
        f.repo.cleanup();
      }
    },
  );
});
