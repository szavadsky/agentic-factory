import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runLintGate } from "../../scripts/lint.js";
import { MANIFEST } from "../../scripts/plugin-manifest.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";
import { stubTools } from "./lint-helpers.js";

describe("lint gate tool output", () => {
  let root: string;

  function writeFixture(file: string, text: string): void {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }

  beforeEach(() => {
    root = makeTmp("lint-gate-output-");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("does not crash on tool output past the spawn buffer", () => {
    writeFixture(
      MANIFEST,
      JSON.stringify({ name: "fixture-plugin", skills: "./skills/" }),
    );
    writeFixture(
      "skills/run/SKILL.md",
      "---\nname: run\ndescription: Run it.\n---\n",
    );
    stubTools(root);
    writeStubExecutable(
      path.join(root, "node_modules", ".bin"),
      "biome",
      `process.stdout.write("x".repeat(2 * 1024 * 1024));`,
    );
    const result = runLintGate(root);
    expect(result.code).toBe(0);
    expect(result.output.length).toBeGreaterThan(2 * 1024 * 1024);
  }, 60_000);

  it("reports each pass as it starts without entering the verdict output", () => {
    writeFixture(
      MANIFEST,
      JSON.stringify({ name: "fixture-plugin", skills: "./skills/" }),
    );
    writeFixture(
      "skills/run/SKILL.md",
      "---\nname: run\ndescription: Run it.\n---\n",
    );
    stubTools(root);
    const progress: string[] = [];
    const result = runLintGate(root, (label) => {
      progress.push(label);
    });
    expect(progress).toEqual([
      "checks",
      "biome report",
      "biome errors",
      "knip",
    ]);
    expect(result.code).toBe(0);
    expect(result.output).not.toContain("biome report");
  }, 60_000);

  it("does not announce knip when a biome pass reds first", () => {
    writeFixture(
      MANIFEST,
      JSON.stringify({ name: "fixture-plugin", skills: "./skills/" }),
    );
    writeFixture(
      "skills/run/SKILL.md",
      "---\nname: run\ndescription: Run it.\n---\n",
    );
    stubTools(root);
    writeStubExecutable(
      path.join(root, "node_modules", ".bin"),
      "biome",
      `process.exit(1);`,
    );
    const progress: string[] = [];
    const result = runLintGate(root, (label) => {
      progress.push(label);
    });
    expect(progress).toEqual(["checks", "biome report", "biome errors"]);
    expect(result.code).not.toBe(0);
  }, 60_000);
});
