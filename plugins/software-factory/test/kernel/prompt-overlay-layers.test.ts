import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import { loadConfigs } from "../../src/kernel/config.js";
import { loadPrompts } from "../../src/kernel/prompts.js";

let root: string;

beforeEach(() => {
  root = makeTmp("factory-overlay-layers-");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(relPath: string, text: string): void {
  const file = path.join(root, relPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

/** The library a launch builds from this repo's three config layers. */
function library() {
  const configs = loadConfigs(root);
  return loadPrompts(configs.process, root, {
    run: configs.run,
    repo: configs.repo,
  });
}

describe("prompt overlay layers", () => {
  beforeEach(() => {
    write(".factory/process.yaml", "promptsDir: process-prompts\n");
    write(".factory/run.yaml", "promptsDir: run-prompts\n");
  });

  it("overlays one file from each of the run, repo and process layers", () => {
    write("run-prompts/top/initial/front.md", "run-layer-marker\n");
    write(".factory/prompts/include/rules/task-size.md", "repo-layer-marker\n");
    write(
      "process-prompts/include/rules/plan-read-only.md",
      "process-layer-marker\n",
    );

    const prompts = library();
    expect(prompts.render("front", {})).toBe("run-layer-marker\n");
    expect(prompts.render("include/rules/task-size", {})).toBe(
      "repo-layer-marker\n",
    );
    expect(prompts.render("include/rules/plan-read-only", {})).toBe(
      "process-layer-marker\n",
    );
  });

  it("renders a run-overlaid template with partials from lower layers", () => {
    write(
      "run-prompts/top/initial/front.md",
      "run-layer-marker\n{% include 'rules/task-size' %}\n",
    );
    write(".factory/prompts/include/rules/task-size.md", "repo-layer-marker\n");

    const rendered = library().render("front", {});
    expect(rendered).toContain("run-layer-marker");
    expect(rendered).toContain("repo-layer-marker");
  });

  it("resolves a file overridden at every layer by the most specific layer", () => {
    write(
      ".factory/prompts/include/rules/plan-read-only.md",
      "repo-layer-marker\n",
    );
    write(
      "process-prompts/include/rules/plan-read-only.md",
      "process-layer-marker\n",
    );
    write("run-prompts/include/rules/plan-read-only.md", "run-layer-marker\n");

    expect(library().render("include/rules/plan-read-only", {})).toBe(
      "run-layer-marker\n",
    );

    fs.rmSync(path.join(root, "run-prompts/include/rules/plan-read-only.md"));
    expect(library().render("include/rules/plan-read-only", {})).toBe(
      "repo-layer-marker\n",
    );

    fs.rmSync(
      path.join(root, ".factory/prompts/include/rules/plan-read-only.md"),
    );
    expect(library().render("include/rules/plan-read-only", {})).toBe(
      "process-layer-marker\n",
    );

    fs.rmSync(
      path.join(root, "process-prompts/include/rules/plan-read-only.md"),
    );
    const builtin = library().render("include/rules/plan-read-only", {});
    expect(builtin).not.toContain("layer-marker");
    expect(builtin.trim().length).toBeGreaterThan(0);
  });

  it("keeps configuration text above its own layer's file and below a higher layer's", () => {
    write(
      ".factory/process.yaml",
      "promptsDir: process-prompts\ncalibration: process-calibration-text\n",
    );
    write(
      "process-prompts/include/rules/calibration.md",
      "process-calibration-file\n",
    );
    expect(library().render("include/rules/calibration", {})).toBe(
      "process-calibration-text",
    );

    write(
      ".factory/prompts/include/rules/calibration.md",
      "repo-calibration-file\n",
    );
    expect(library().render("include/rules/calibration", {})).toBe(
      "repo-calibration-file\n",
    );
  });

  it("appends the run's selected preset to the calibration resolved beneath it", () => {
    write(
      ".factory/process.yaml",
      "promptsDir: process-prompts\npresets:\n  custom: { calibration: run-preset-calibration }\n",
    );
    write(".factory/run.yaml", "promptsDir: run-prompts\npreset: custom\n");
    write(
      ".factory/prompts/include/rules/calibration.md",
      "repo-calibration-file\n",
    );

    expect(library().render("include/rules/calibration", {})).toBe(
      "repo-calibration-file\n\nrun-preset-calibration",
    );

    write("run-prompts/include/rules/calibration.md", "run-calibration-file\n");
    expect(library().render("include/rules/calibration", {})).toBe(
      "run-calibration-file\n\nrun-preset-calibration",
    );
  });

  it("renders the effective calibration field file in the calibration prompt", () => {
    write(
      ".factory/prompts/include/fields/outcome/concerns.calibration.md",
      "who must act: `owner` (field override)\n",
    );

    const rendered = library().render("include/rules/calibration", {});
    expect(rendered).toContain("who must act: `owner` (field override)");
    expect(rendered).not.toContain("nothing blocked, no one acts");
    expect(rendered).toContain("Record only a real limitation worth keeping");
    expect(rendered).toContain(
      "Filter: raise a concern only when acting without it would be wrong.",
    );
  });
});
