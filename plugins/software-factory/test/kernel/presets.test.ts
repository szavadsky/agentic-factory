import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import {
  loadConfigs,
  packageRoot,
  processConfigSchema,
} from "../../src/kernel/config.js";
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
      sessions: { dir: "", keepRuns: 5, retention: "short" },
      preset: "custom",
    } as RunConfig;

    const lib = loadPrompts(process, os.tmpdir(), { run });
    expect(lib.render("calibration", {})).toBe("DEFAULT\n\nCUSTOM");

    const withBuiltinBase = loadPrompts(
      {
        ...process,
        calibration: undefined,
      },
      os.tmpdir(),
      { run },
    );
    const rendered = withBuiltinBase.render("calibration", {});
    expect(rendered).toContain("What is achieved goes in");
    expect(rendered).toContain("Record one only for a real limitation");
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
      sessions: { dir: "", keepRuns: 5, retention: "short" },
      preset: "other",
    } as RunConfig;

    const lib = loadPrompts(process, os.tmpdir(), { run });
    expect(lib.render("calibration", {})).toBe("DEFAULT");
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
        sessions: { dir: "", keepRuns: 5, retention: "short" },
        preset,
      } as RunConfig;
      const lib = loadPrompts(process, os.tmpdir(), { run });
      expect(lib.render("calibration", {})).toBe(expected);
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
        sessions: { dir: "", keepRuns: 5, retention: "short" },
        preset: "any",
      } as RunConfig;
      const lib = loadPrompts(process, os.tmpdir(), { run });
      expect(lib.render("calibration", {})).toBe("DEFAULT");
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
    ).render("calibration", {});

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
        sessions: { dir: "", keepRuns: 5, retention: "short" },
        preset: "bare",
      } as RunConfig;
      const lib = loadPrompts(process, os.tmpdir(), { run });
      expect(lib.render("calibration", {})).toBe(builtinAlone);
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

  it("renders shared calibration asks plus distinct human-involvement criteria in architect and PM prompts per shipped preset", () => {
    const base = loadConfigs(packageRoot);
    expect(Object.keys(base.process.presets ?? {}).sort()).toEqual(
      [...SHIPPED_PRESETS].sort(),
    );

    const decideAlone = new Map<string, string>();
    const blocksOnUser = new Map<string, string>();
    for (const preset of SHIPPED_PRESETS) {
      const renders = dryRunPrompts(
        { ...base, run: { ...base.run, preset } },
        packageRoot,
      );
      for (const role of ["architect", "pm"] as const) {
        const render = renders.find((entry) => entry.name === role);
        if (!render) throw new Error(`missing ${role} render for ${preset}`);
        const text = render.text;
        expect(text).not.toContain("{{");
        expect(text).not.toContain("{%");

        const section = calibrationSection(text);
        const lower = section.toLowerCase();
        for (const phrase of PERSONA_PHRASES) {
          expect(
            lower,
            `${preset} (${role}) contains persona text "${phrase}"`,
          ).not.toContain(phrase);
        }
        expect(section).toContain("`fyi`");
        expect(section).toContain(
          "Record one only for a real limitation worth keeping on file",
        );
        expect(section).toContain("When in doubt, this is the calibration.");
        expect(section).toContain("Calibrate by who acts");
        expect(section).toContain("`architect`");
        expect(section).toContain("`owner`");
        expect(section).toContain("A remarkable is");
        expect(section).toContain("What is achieved goes in");
        expect(section).toContain("What is of concern goes in");
        expect(section).toContain("Autonomy:");
        expect(section).toContain("Filter:");
        const roleDecide = criteriaLine(section, "Decide alone:");
        const roleBlocks = criteriaLine(section, "Blocks on user");
        if (role === "architect") {
          decideAlone.set(preset, roleDecide);
          blocksOnUser.set(preset, roleBlocks);
        } else {
          expect(roleDecide).toBe(decideAlone.get(preset) ?? "");
          expect(roleBlocks).toBe(blocksOnUser.get(preset) ?? "");
        }
      }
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

function presetsPart6() {
  it("defines shared calibration text once without duplicating it in shipped presets, and preserves repo calibration shadows", () => {
    const base = loadConfigs(packageRoot);
    for (const [name, entry] of Object.entries(base.process.presets ?? {})) {
      const text = entry.calibration ?? "";
      expect(text, name).not.toContain("A concern is a recorded debt");
      expect(text, name).not.toContain("{% include 'remarkable' %}");
      expect(text, name).not.toContain("Filter: raise a concern");
    }

    const repoRoot = makeTmp("factory-preset-shadow-");
    try {
      const promptDir = path.join(repoRoot, ".factory", "prompts");
      fs.mkdirSync(promptDir, { recursive: true });
      fs.writeFileSync(
        path.join(promptDir, "calibration.md"),
        "SHADOW CALIBRATION",
      );
      const lib = loadPrompts(
        {
          ...base.process,
          presets: { custom: { calibration: "CUSTOM CRITERIA" } },
        },
        repoRoot,
        { run: { ...base.run, preset: "custom" } },
      );
      expect(lib.render("calibration", {})).toBe(
        "SHADOW CALIBRATION\n\nCUSTOM CRITERIA",
      );
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });
}
