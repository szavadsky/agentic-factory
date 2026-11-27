import { describe, expect, it } from "bun:test";
import os from "node:os";
import { loadConfigs, packageRoot } from "../../src/kernel/config.js";
import { dryRunPrompts } from "../../src/kernel/prompt-dry-run.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import type { ProcessConfig, RunConfig } from "../../src/kernel/types.js";
import { TEST_ARCHITECTURE, TEST_BOUNDARY } from "./helpers.js";

describe("presets", () => {
  presetsPart1();
  presetsPart2();
  presetsPart3();
  presetsPart4();
  presetsPart5();
});

function presetsPart1() {
  it("uses the preset calibration when defined", () => {
    const process: ProcessConfig = {
      taskTypes: {},
      flows: {},
      boundary: TEST_BOUNDARY,
      architecture: TEST_ARCHITECTURE,
      reminders: 1,
      calibration: "DEFAULT",
      presets: {
        custom: { calibration: "CUSTOM" },
      },
    };
    const run: RunConfig = {
      aliases: {},
      limits: { iterations: 1, planCheckRounds: 2 },
      sessions: { dir: "", keepRuns: 5, retention: "short" },
      preset: "custom",
    } as RunConfig;

    const lib = loadPrompts(process, os.tmpdir(), { run });
    expect(lib.render("calibration", {})).toBe("CUSTOM");
  });
}

function presetsPart2() {
  it("uses the default calibration when preset is not defined", () => {
    const process: ProcessConfig = {
      taskTypes: {},
      flows: {},
      boundary: TEST_BOUNDARY,
      architecture: TEST_ARCHITECTURE,
      reminders: 1,
      calibration: "DEFAULT",
      presets: {
        custom: { calibration: "CUSTOM" },
      },
    };
    const run: RunConfig = {
      aliases: {},
      limits: { iterations: 1, planCheckRounds: 2 },
      sessions: { dir: "", keepRuns: 5, retention: "short" },
      preset: "other",
    } as RunConfig;

    const lib = loadPrompts(process, os.tmpdir(), { run });
    expect(lib.render("calibration", {})).toBe("DEFAULT");
  });
}

function presetsPart3() {
  it("uses the preset calibration for each shipped preset", () => {
    const process: ProcessConfig = {
      taskTypes: {},
      flows: {},
      boundary: TEST_BOUNDARY,
      architecture: TEST_ARCHITECTURE,
      reminders: 1,
      calibration: "DEFAULT",
      presets: {
        autonomous: { calibration: "AUTO" },
        principal: { calibration: "PRINCIPAL" },
        detailed: { calibration: "DETAILED" },
      },
    };

    for (const [preset, expected] of [
      ["autonomous", "AUTO"],
      ["principal", "PRINCIPAL"],
      ["detailed", "DETAILED"],
    ] as const) {
      const run: RunConfig = {
        aliases: {},
        limits: { iterations: 1, planCheckRounds: 2 },
        sessions: { dir: "", keepRuns: 5, retention: "short" },
        preset,
      } as RunConfig;
      const lib = loadPrompts(process, os.tmpdir(), { run });
      expect(lib.render("calibration", {})).toBe(expected);
    }
  });
}

function presetsPart4() {
  it("behaves correctly when presets are undefined or empty", () => {
    const processNoPresets: ProcessConfig = {
      taskTypes: {},
      flows: {},
      boundary: TEST_BOUNDARY,
      architecture: TEST_ARCHITECTURE,
      reminders: 1,
      calibration: "DEFAULT",
    };
    const processEmptyPresets: ProcessConfig = {
      ...processNoPresets,
      presets: {},
    };

    for (const process of [processNoPresets, processEmptyPresets]) {
      const run: RunConfig = {
        aliases: {},
        limits: { iterations: 1, planCheckRounds: 2 },
        sessions: { dir: "", keepRuns: 5, retention: "short" },
        preset: "any",
      } as RunConfig;
      const lib = loadPrompts(process, os.tmpdir(), { run });
      expect(lib.render("calibration", {})).toBe("DEFAULT");
    }
  });
}

function calibrationSection(renderedPrompt: string): string {
  const marker = "\n## Calibration\n";
  const start = renderedPrompt.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const rest = renderedPrompt.slice(start + marker.length);
  const nextHeading = rest.indexOf("\n## ");
  return (nextHeading === -1 ? rest : rest.slice(0, nextHeading)).trim();
}

function criteriaLine(section: string, prefix: string): string {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^- ${escaped}.*$`, "m").exec(section);
  if (!match) {
    throw new Error(`missing "${prefix}" line in calibration section`);
  }
  return match[0];
}

function presetsPart5() {
  const SHIPPED_PRESETS = ["autonomous", "principal", "detailed"] as const;
  const PERSONA_PHRASES = [
    "high agency",
    "principal engineer",
    "clarity and robustness",
    "step-by-step explanations",
    "you are an autonomous",
    "you provide highly detailed",
  ];

  it("renders distinct human-involvement decide-alone criteria in the architect prompt per shipped preset", () => {
    const base = loadConfigs(packageRoot);
    expect(Object.keys(base.process.presets ?? {}).sort()).toEqual(
      [...SHIPPED_PRESETS].sort(),
    );

    const decideAlone = new Map<string, string>();
    const blocksOnUser = new Map<string, string>();
    for (const preset of SHIPPED_PRESETS) {
      const render = dryRunPrompts(
        { ...base, run: { ...base.run, preset } },
        packageRoot,
      ).find((entry) => entry.name === "architect");
      if (!render) throw new Error(`missing architect render for ${preset}`);
      const text = render.text;
      expect(text).not.toContain("{{");
      expect(text).not.toContain("{%");

      const section = calibrationSection(text);
      const lower = section.toLowerCase();
      for (const phrase of PERSONA_PHRASES) {
        expect(
          lower,
          `${preset} contains persona text "${phrase}"`,
        ).not.toContain(phrase);
      }
      expect(section).toContain("`fyi`");
      expect(section).toContain("`architect`");
      expect(section).toContain("`owner`");
      expect(section).toContain("A remarkable is");
      decideAlone.set(preset, criteriaLine(section, "Decide alone:"));
      blocksOnUser.set(preset, criteriaLine(section, "Blocks on user"));
    }

    expect(new Set(decideAlone.values()).size).toBe(SHIPPED_PRESETS.length);
    expect((decideAlone.get("autonomous") ?? "").toLowerCase()).toContain(
      "architecture, stack/layer choices",
    );
    expect((decideAlone.get("principal") ?? "").toLowerCase()).toContain(
      "routine internal interfaces",
    );
    expect((decideAlone.get("detailed") ?? "").toLowerCase()).toContain(
      "only local task mechanics",
    );

    expect(new Set(blocksOnUser.values()).size).toBe(SHIPPED_PRESETS.length);
    expect((blocksOnUser.get("autonomous") ?? "").toLowerCase()).toContain(
      "irreversible intent ambiguity",
    );
    expect((blocksOnUser.get("principal") ?? "").toLowerCase()).toContain(
      "external interfaces and config shapes",
    );
    expect((blocksOnUser.get("detailed") ?? "").toLowerCase()).toContain(
      "major internal interfaces",
    );
  });
}
