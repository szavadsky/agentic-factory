import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ConfigError, loadConfigs } from "../../src/kernel/config.js";
import { validProjectTypes } from "../../src/kernel/project-types.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import { FIXTURE_PROCESS_DEFAULT } from "../helpers/fixture-process.js";
import { disposeTree, makeTmp } from "../helpers/tmp.js";
import { runValidate, validRunConfig, writeFile } from "../helpers/validate.js";

let root: string;

beforeEach(() => {
  root = makeTmp("factory-project-type-");
});

afterEach(() => {
  disposeTree(root);
});

describe("projectType guard", () => {
  it("fails factory validate on projectType: softwre", async () => {
    const file = writeFile(root, "process.yaml", "projectType: softwre\n");
    const result = await runValidate(file);
    expect(result.code).toBe(1);
    expect(result.err).toContain('unknown projectType "softwre"');
    expect(result.err).toContain("software");
  });

  it("rejects non-project-type architect fragment names and accepts software or empty override", async () => {
    writeFile(root, ".factory/run.yaml", validRunConfig());
    const bad = writeFile(
      root,
      ".factory/process.yaml",
      "projectType: bounds\n",
    );
    const badResult = await runValidate(bad);
    expect(badResult.code).toBe(1);
    expect(badResult.err).toContain('unknown projectType "bounds"');

    const cleared = writeFile(
      root,
      ".factory/process.yaml",
      'projectType: ""\n',
    );
    const clearedResult = await runValidate(cleared);
    expect(clearedResult.code).toBe(0);
    expect(clearedResult.out).toContain(": valid");

    const software = writeFile(
      root,
      ".factory/process.yaml",
      "projectType: software\n",
    );
    const softwareResult = await runValidate(software);
    expect(softwareResult.code).toBe(0);
    expect(softwareResult.out).toContain(": valid");
  });

  it("discovers only fragment-backed project types and rejects unbacked values in loadConfigs", () => {
    expect(validProjectTypes()).toEqual(["software"]);

    const promptsDir = path.join(root, "prompts");
    fs.mkdirSync(path.join(promptsDir, "include/architect"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(promptsDir, "include/author/architect"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(promptsDir, "include/architect/bounds.md"),
      "bounds\n",
    );
    fs.writeFileSync(
      path.join(promptsDir, "include/author/architect/body.md"),
      "body\n",
    );
    expect(validProjectTypes(promptsDir)).toEqual([]);

    fs.mkdirSync(path.join(promptsDir, "include/project-type"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(promptsDir, "include/project-type/hardware.md"),
      "hardware\n",
    );
    expect(validProjectTypes(promptsDir)).toEqual(["hardware"]);

    for (const bad of ["softwre", "bounds", "   "]) {
      writeFile(
        root,
        ".factory/process.yaml",
        `projectType: ${JSON.stringify(bad)}\n`,
      );
      expect(() => loadConfigs(root)).toThrow(ConfigError);
    }
    writeFile(root, ".factory/process.yaml", 'projectType: ""\n');
    expect(loadConfigs(root).process.projectType).toBe("");
  });

  it("includes project-type/<project_type> dynamically by project_type name", () => {
    writeFile(
      root,
      ".factory/prompts/top/initial/type-probe.md",
      '{% include "project-type/{{ project_type }}" %}',
    );
    writeFile(
      root,
      ".factory/prompts/include/project-type/hardware.md",
      "## Hardware responsibilities\n- Verify timing closure.\n",
    );
    const configs = loadConfigs(root, {
      processDefaultPath: FIXTURE_PROCESS_DEFAULT,
    });
    const library = loadPrompts(
      { ...configs.process, projectType: "hardware" },
      root,
    );
    const rendered = library.render("type-probe", {});
    expect(rendered).toContain("## Hardware responsibilities");
    expect(rendered).toContain("Verify timing closure.");
  });
});
