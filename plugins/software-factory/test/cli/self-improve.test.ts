import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { missingPromptFindings } from "../../src/kernel/prompt-contract-required.js";
import { promptLayersFor } from "../../src/kernel/prompts.js";
import { schemaFindings } from "../../src/cli/commands/validate-files.js";
import {
  loadProcessConfig,
  processOverrideSchema,
} from "../../src/kernel/config.js";
import { requiredAliases } from "../../src/kernel/preflight/required-aliases.js";
import {
  MANIFEST,
  pluginManifestProblems,
} from "../../scripts/plugin-manifest.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import {
  fence,
  installPlugin,
  runInstallLines,
} from "./self-improve-install.js";
import { fixturePlugin } from "./self-improve-launch.js";

function installTest(): void {
  it("installs as a plugin manifest that leaves the flow to its skill", () => {
    const fixture = fixturePlugin();
    expect(pluginManifestProblems(fixture.dir)).toEqual([]);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(fixture.dir, MANIFEST), "utf8"),
    );
    expect(manifest.name).toBe("fixture-plugin");
    expect(manifest.skills).toBe("./skills/");
    expect(fs.existsSync(fixture.skillFile)).toBe(true);
    for (const field of ["commands", "hooks", "mcpServers"]) {
      expect(manifest).not.toHaveProperty(field);
    }
    const repo = createTmpRepo();
    try {
      runInstallLines(
        fixture.dir,
        repo.dir,
        fence(
          fs.readFileSync(fixture.skillFile, "utf8"),
          "bash fixture-install",
        ),
      );
      expect(
        fs.readFileSync(path.join(repo.dir, ".factory/process.yaml"), "utf8"),
      ).toContain("fixture overlay");
      expect(
        fs.readFileSync(
          path.join(repo.dir, ".factory/prompts/top/initial/fixture.md"),
          "utf8",
        ),
      ).toContain("fixture prompt");
    } finally {
      repo.cleanup();
    }
  });
}

/** The overlay is valid, every step's prompt resolves. */
function overlayTest(): void {
  it("ships a process overlay whose flows validate and resolve", () => {
    const repo = createTmpRepo();
    try {
      installPlugin(repo.dir);
      const processFile = path.join(repo.dir, ".factory/process.yaml");
      const text = fs.readFileSync(processFile, "utf8");
      expect(schemaFindings(text, processFile, processOverrideSchema)).toEqual(
        [],
      );
      const process = loadProcessConfig(repo.dir);
      expect(
        missingPromptFindings(
          process,
          promptLayersFor(process, repo.dir),
          processFile,
        ),
      ).toEqual([]);
      expect(requiredAliases(process).has("assess")).toBe(true);
    } finally {
      repo.cleanup();
    }
  });
}

describe("self-improve plugin", () => {
  installTest();
});

describe("self-improve flows", () => {
  overlayTest();
});
