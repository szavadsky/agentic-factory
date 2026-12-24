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
import { architectureFlowForReason } from "../../src/kernel/architect-flow.js";
import type { ArchitectureFlow } from "../../src/kernel/types.js";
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

function stepIds(flow: ArchitectureFlow): string[] {
  return flow.steps.map((step) => step.id);
}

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

/** The overlay is valid, every step's prompt resolves, and the reasons differ. */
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
      const evenAssess = architectureFlowForReason(
        process,
        "iteration-done",
        2,
      ).steps.find((step) => step.id === "assess");
      expect(evenAssess).toMatchObject({ preparesPack: true });
      expect(stepIds(architectureFlowForReason(process, "initial", 1))).toEqual(
        ["architect", "planreview", "pm"],
      );
      for (const reason of [
        "concerns",
        "iteration-done",
        "steer",
        "relaunch",
      ] as const) {
        expect(stepIds(architectureFlowForReason(process, reason, 2))).toEqual([
          "assess",
          "architect",
          "codereview",
          "planreview",
          "pm",
        ]);
        const odd = architectureFlowForReason(process, reason, 3);
        expect(stepIds(odd)).toEqual([
          "assess",
          "statusreview",
          "codebasereview",
          "architect",
          "planreview",
          "pm",
        ]);
        expect(
          odd.steps.find((step) => step.id === "statusreview"),
        ).toMatchObject({ prompt: "status-review", alias: "architect" });
        expect(
          odd.steps.find((step) => step.id === "codebasereview"),
        ).toMatchObject({ prompt: "codebase-review", alias: "architect" });
      }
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
