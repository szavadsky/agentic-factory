import { describe, expect, it, setDefaultTimeout } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { statusGoal } from "../../src/cli/commands/goal.js";
import { runGoal } from "../../src/kernel/launch.js";
import { preflight } from "../../src/kernel/preflight.js";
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

const VALID_TOP = [
  "Do TASKFILE in W.",
  "{%- comment -%}definitions{%- endcomment -%}",
  "- `TASKFILE` = `{{ task_path }}`",
  "- `W` = `{{ worktree }}`",
  "{%- comment -%}enddefinitions{%- endcomment -%}",
  "",
].join("\n");

describe("prompt contract in launch preflight", () => {
  it("stops a launch on a broken overlay top, naming its file", async () => {
    const f = await preflightFixture();
    try {
      const file = writeOverlay(
        f.repo.dir,
        "prompts/top/initial/implementer.md",
        "Broken prompt without a definitions block {{ task_path }}\n",
      );
      f.repo.commit("broken prompt overlay");
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          file,
          key: "definitions-block",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("renders every field file, stopping on a broken overlay field file by name", async () => {
    const f = await preflightFixture();
    try {
      const file = writeOverlay(
        f.repo.dir,
        "prompts/include/fields/task/slug.md",
        "Broken field description {{ nope }}\n",
      );
      f.repo.commit("broken field overlay");
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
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

  it("reports a missing include in an overlay shadowing a shipped partial, naming the overlay file", async () => {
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
          key: "orphan-include",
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
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({ file, key: "field-bijection" }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("settles only prompt-contract findings under the launch override and returns them", async () => {
    const f = await preflightFixture();
    try {
      const file = writeOverlay(
        f.repo.dir,
        "prompts/top/initial/implementer.md",
        "Broken prompt without a definitions block {{ task_path }}\n",
      );
      f.repo.commit("broken prompt overlay");
      const result = await preflight({
        ...f.input,
        launchOverride: "owner accepts the prompt risk",
      });
      expect(result.overridden).toContainEqual(
        expect.objectContaining({
          file,
          key: "definitions-block",
          scope: "prompt-contract",
        }),
      );
      const blocked = await preflightRefusal({
        ...f.input,
        harnesses: new Map(),
        launchOverride: "owner accepts the prompt risk",
      });
      expect(
        blocked.findings.some((finding) => finding.scope !== "prompt-contract"),
      ).toBe(true);
    } finally {
      f.repo.cleanup();
    }
  });

  it("shows an overridden prompt finding and reason in status", async () => {
    const goal = makeGoal();
    const priceSource = testPriceSource(goal.repo.dir);
    try {
      const file = writeOverlay(
        goal.repo.dir,
        "prompts/top/initial/implementer.md",
        "Broken prompt without a definitions block {{ task_path }}\n",
      );
      goal.repo.commit("broken prompt overlay");
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        pinGateOverride: "owner accepts the prompt risk",
        harnesses: { fake: doneHarness() },
        priceSource,
      });
      expect(result.stop).toBe("done");
      const status = await statusGoal(goal.repo.dir, "demo", { priceSource });
      expect(
        status.preflightWarnings.some(
          (warning) =>
            warning.includes(file) &&
            warning.includes("definitions-block") &&
            warning.includes("owner accepts the prompt risk"),
        ),
      ).toBe(true);
    } finally {
      cleanup(goal);
    }
  }, 60_000);

  it("attributes an invalid preset calibration addendum to the run config", async () => {
    const f = await preflightFixture(
      `${RUN_HEAD_NO_HIGHEST}preset: custom\n`,
      undefined,
      'presets:\n  custom:\n    calibration: "{% if broken %}"\n',
    );
    try {
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          file: path.join(f.repo.dir, ".factory", "run.yaml"),
          key: "syntax",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
});
