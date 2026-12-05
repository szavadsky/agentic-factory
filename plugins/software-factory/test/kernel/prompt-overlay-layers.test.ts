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
    write("run-prompts/front.md", "run-layer-marker\n");
    write(".factory/prompts/task-size.md", "repo-layer-marker\n");
    write("process-prompts/plan-read-only.md", "process-layer-marker\n");

    const prompts = library();
    expect(prompts.render("front", {})).toBe("run-layer-marker\n");
    expect(prompts.render("task-size", {})).toBe("repo-layer-marker\n");
    expect(prompts.render("plan-read-only", {})).toBe("process-layer-marker\n");
  });

  it("renders a run-overlaid template with partials from lower layers", () => {
    write(
      "run-prompts/front.md",
      "run-layer-marker\n{% include 'task-size' -%}\n",
    );
    write(".factory/prompts/task-size.md", "repo-layer-marker\n");

    const rendered = library().render("front", {});
    expect(rendered).toContain("run-layer-marker");
    expect(rendered).toContain("repo-layer-marker");
  });

  it("resolves a file overridden at every layer by the most specific layer", () => {
    write(".factory/prompts/plan-read-only.md", "repo-layer-marker\n");
    write("process-prompts/plan-read-only.md", "process-layer-marker\n");
    write("run-prompts/plan-read-only.md", "run-layer-marker\n");

    expect(library().render("plan-read-only", {})).toBe("run-layer-marker\n");

    fs.rmSync(path.join(root, "run-prompts/plan-read-only.md"));
    expect(library().render("plan-read-only", {})).toBe("repo-layer-marker\n");

    fs.rmSync(path.join(root, ".factory/prompts/plan-read-only.md"));
    expect(library().render("plan-read-only", {})).toBe(
      "process-layer-marker\n",
    );

    fs.rmSync(path.join(root, "process-prompts/plan-read-only.md"));
    const builtin = library().render("plan-read-only", {});
    expect(builtin).not.toContain("layer-marker");
    expect(builtin.trim().length).toBeGreaterThan(0);
  });

  it("keeps configuration text above its own layer's file and below a higher layer's", () => {
    write(
      ".factory/process.yaml",
      "promptsDir: process-prompts\ncalibration: process-calibration-text\n",
    );
    write("process-prompts/calibration.md", "process-calibration-file\n");
    expect(library().render("calibration", {})).toBe(
      "process-calibration-text",
    );

    write(".factory/prompts/calibration.md", "repo-calibration-file\n");
    expect(library().render("calibration", {})).toBe("repo-calibration-file\n");
  });

  it("appends the run's selected preset to the calibration resolved beneath it", () => {
    write(
      ".factory/process.yaml",
      "promptsDir: process-prompts\npresets:\n  custom: { calibration: run-preset-calibration }\n",
    );
    write(".factory/run.yaml", "promptsDir: run-prompts\npreset: custom\n");
    write(".factory/prompts/calibration.md", "repo-calibration-file\n");

    expect(library().render("calibration", {})).toBe(
      "repo-calibration-file\n\nrun-preset-calibration",
    );

    write("run-prompts/calibration.md", "run-calibration-file\n");
    expect(library().render("calibration", {})).toBe(
      "run-calibration-file\n\nrun-preset-calibration",
    );
  });
});
