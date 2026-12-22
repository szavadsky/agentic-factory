import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import { processConfigSchema } from "../../src/kernel/config.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import type { ProcessConfig, RunConfig } from "../../src/kernel/types.js";
import { TEST_ARCHITECTURE, TEST_BOUNDARY } from "./helpers.js";

describe("presets", () => {
  presetsPart1();
  presetsPart2();
  presetsPart3();
  presetsPart4();
  presetsPart6();
});

function presetsPart1() {
  it("appends the preset criteria to calibration when defined", () => {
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
      sessions: {
        dir: "",
        keepRuns: 5,
        retention: "short",
        acpxRetentionHours: 48,
      },
      preset: "custom",
    } as RunConfig;

    const lib = loadPrompts(process, os.tmpdir(), { run });
    expect(lib.render("include/rules/calibration", {})).toBe(
      "DEFAULT\n\nCUSTOM",
    );

    const withBuiltinBase = loadPrompts(
      {
        ...process,
        calibration: undefined,
      },
      os.tmpdir(),
      { run },
    );
    const rendered = withBuiltinBase.render("include/rules/calibration", {});
    expect(rendered.endsWith("\n\nCUSTOM")).toBe(true);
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
      sessions: {
        dir: "",
        keepRuns: 5,
        retention: "short",
        acpxRetentionHours: 48,
      },
      preset: "other",
    } as RunConfig;

    const lib = loadPrompts(process, os.tmpdir(), { run });
    expect(lib.render("include/rules/calibration", {})).toBe("DEFAULT");
  });
}

function presetsPart3() {
  it("appends the preset criteria for each shipped preset", () => {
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
      ["autonomous", "DEFAULT\n\nAUTO"],
      ["principal", "DEFAULT\n\nPRINCIPAL"],
      ["detailed", "DEFAULT\n\nDETAILED"],
    ] as const) {
      const run: RunConfig = {
        aliases: {},
        limits: { iterations: 1, planCheckRounds: 2 },
        sessions: {
          dir: "",
          keepRuns: 5,
          retention: "short",
          acpxRetentionHours: 48,
        },
        preset,
      } as RunConfig;
      const lib = loadPrompts(process, os.tmpdir(), { run });
      expect(lib.render("include/rules/calibration", {})).toBe(expected);
    }
  });
}

function presetsPart4() {
  it("behaves correctly when presets are undefined, empty, or have no own criteria", () => {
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
        sessions: {
          dir: "",
          keepRuns: 5,
          retention: "short",
          acpxRetentionHours: 48,
        },
        preset: "any",
      } as RunConfig;
      const lib = loadPrompts(process, os.tmpdir(), { run });
      expect(lib.render("include/rules/calibration", {})).toBe("DEFAULT");
    }

    const builtinAlone = loadPrompts(
      {
        taskTypes: {},
        flows: {},
        boundary: TEST_BOUNDARY,
        architecture: TEST_ARCHITECTURE,
        reminders: 1,
      },
      os.tmpdir(),
    ).render("include/rules/calibration", {});

    for (const emptyEntry of [
      {},
      { calibration: "" },
      { calibration: "   \n" },
    ]) {
      expect(
        processConfigSchema.safeParse({
          boundary: TEST_BOUNDARY,
          architecture: TEST_ARCHITECTURE,
          presets: { bare: emptyEntry },
        }).success,
      ).toBe(true);
      const process: ProcessConfig = {
        taskTypes: {},
        flows: {},
        boundary: TEST_BOUNDARY,
        architecture: TEST_ARCHITECTURE,
        reminders: 1,
        presets: { bare: emptyEntry as { calibration?: string } },
      };
      const run = {
        aliases: {},
        limits: { iterations: 1, planCheckRounds: 2 },
        sessions: {
          dir: "",
          keepRuns: 5,
          retention: "short",
          acpxRetentionHours: 48,
        },
        preset: "bare",
      } as RunConfig;
      const lib = loadPrompts(process, os.tmpdir(), { run });
      expect(lib.render("include/rules/calibration", {})).toBe(builtinAlone);
    }
  });
}

function presetsPart6() {
  it("preserves a repo calibration shadow under a preset's criteria", () => {
    const repoDir = makeTmp("factory-preset-shadow-");
    const promptDir = path.join(
      repoDir,
      ".factory",
      "prompts",
      "include",
      "rules",
    );
    fs.mkdirSync(promptDir, { recursive: true });
    fs.writeFileSync(
      path.join(promptDir, "calibration.md"),
      "SHADOW CALIBRATION",
    );
    const lib = loadPrompts(
      {
        taskTypes: {},
        flows: {},
        boundary: TEST_BOUNDARY,
        architecture: TEST_ARCHITECTURE,
        reminders: 1,
        presets: { custom: { calibration: "CUSTOM CRITERIA" } },
      },
      repoDir,
      { run: { preset: "custom" } as RunConfig },
    );
    expect(lib.render("include/rules/calibration", {})).toBe(
      "SHADOW CALIBRATION\n\nCUSTOM CRITERIA",
    );
  });
}
