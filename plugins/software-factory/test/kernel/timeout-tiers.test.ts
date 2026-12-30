import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { timeoutTierDetails } from "../../src/harness/types.js";
import { tierTimeoutStop } from "../../src/kernel/agent/turn-timeout.js";
import { loadConfigs } from "../../src/kernel/config.js";
import { turnTimeouts } from "../../src/kernel/flow-timeouts.js";
import type { StepRun } from "../../src/kernel/flow-types.js";
import {
  DEFAULT_TIMEOUTS,
  resolveTimeouts,
  resolveTurnTimeouts,
} from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";

function stepRun(overrides: {
  stepTimeouts?: StepRun["step"]["timeouts"];
  aliasTimeouts?: {
    responseMs?: number;
    noProgressMs?: number;
    abortMs?: number;
  };
  runTimeouts?: {
    responseMs?: number;
    noProgressMs?: number;
    abortMs?: number;
  };
  taskTurnMinutes?: number;
  runTurnMinutes?: number;
}): StepRun {
  return {
    step: { id: "implement", timeouts: overrides.stepTimeouts },
    // Production always sets the raw alias partial here (possibly undefined),
    // never default-filled bounds: resolving the target must not erase the step.
    target: { alias: "implementer", timeouts: overrides.aliasTimeouts },
    task: {
      turnMinutes: overrides.taskTurnMinutes,
    },
    runtime: {
      configs: {
        run: {
          aliases: {
            implementer: { timeouts: overrides.aliasTimeouts },
          },
        },
      },
      limits: {
        timeouts: overrides.runTimeouts,
        turnMinutes: overrides.runTurnMinutes,
      },
    },
  } as unknown as StepRun;
}

describe("three-tier timeouts", () => {
  it("defaults to response 5m, no-progress 20m, abort 6h", () => {
    expect(DEFAULT_TIMEOUTS).toEqual({
      responseMs: 5 * 60_000,
      noProgressMs: 20 * 60_000,
      abortMs: 6 * 60 * 60_000,
    });
    expect(resolveTimeouts()).toEqual(DEFAULT_TIMEOUTS);
    expect(resolveTimeouts({ noProgressMs: 1 })).toEqual({
      ...DEFAULT_TIMEOUTS,
      noProgressMs: 1,
    });
  });

  it("a step-level timeout changes the effective bound for that step only", () => {
    const implement = turnTimeouts(
      stepRun({ stepTimeouts: { abortMs: 11 * 60_000 } }),
    );
    const review = turnTimeouts(stepRun({ stepTimeouts: undefined }));
    expect(implement.abortMs).toBe(11 * 60_000);
    expect(implement.responseMs).toBe(DEFAULT_TIMEOUTS.responseMs);
    expect(review).toEqual(DEFAULT_TIMEOUTS);
  });

  it("an alias bound overrides the step's per tier", () => {
    const resolved = turnTimeouts(
      stepRun({
        stepTimeouts: {
          responseMs: 60_000,
          noProgressMs: 60_000,
          abortMs: 60_000,
        },
        aliasTimeouts: { noProgressMs: 90_000 },
      }),
    );
    expect(resolved).toEqual({
      responseMs: 60_000,
      noProgressMs: 90_000,
      abortMs: 60_000,
    });
  });

  it("run-wide bounds override step and alias, and turnMinutes caps the abort", () => {
    const resolved = turnTimeouts(
      stepRun({
        stepTimeouts: { abortMs: 60 * 60_000 },
        aliasTimeouts: { abortMs: 50 * 60_000 },
        runTimeouts: { abortMs: 40 * 60_000 },
        taskTurnMinutes: 30,
        runTurnMinutes: 10,
      }),
    );
    expect(resolved.abortMs).toBe(10 * 60_000);
  });

  it("the shared turn-timeout site folds the layers and caps abort at the turnMinutes cap", () => {
    expect(resolveTurnTimeouts([{ abortMs: 60 * 60_000 }], 30)).toEqual({
      ...DEFAULT_TIMEOUTS,
      abortMs: 30 * 60_000,
    });
    expect(resolveTurnTimeouts([{ abortMs: 60_000 }], 30).abortMs).toBe(60_000);
    expect(resolveTurnTimeouts([{ responseMs: 1 }]).responseMs).toBe(1);
    expect(resolveTurnTimeouts([], Infinity).abortMs).toBe(
      DEFAULT_TIMEOUTS.abortMs,
    );
    expect(
      turnTimeouts(
        stepRun({
          stepTimeouts: { noProgressMs: 42_000 },
          taskTurnMinutes: 10,
        }),
      ),
    ).toEqual({
      ...DEFAULT_TIMEOUTS,
      noProgressMs: 42_000,
      abortMs: 10 * 60_000,
    });
  });

  it("a timeout stop names the tier that ended the turn", () => {
    expect(tierTimeoutStop("response", 300_000)).toEqual({
      kind: "infra",
      cause: "timeout",
      details: "response timeout 300000ms exceeded",
    });
    expect(tierTimeoutStop("no-progress", 1_200_000).kind).toBe("infra");
    expect(timeoutTierDetails("no-progress", 1_200_000)).toContain(
      "no-progress",
    );
    expect(tierTimeoutStop("abort", 21_600_000)).toEqual({
      kind: "infra",
      cause: "timeout",
      details: "abort timeout 21600000ms exceeded",
    });
  });

  it("parses step timeouts in process.yaml and run timeouts in run.yaml", () => {
    const root = makeTmp("factory-timeouts-");
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      [
        "flows:",
        "  custom:",
        "    steps:",
        "      - id: implement",
        "        prompt: implementer",
        "        alias: implementer",
        "        timeouts: { noProgressMs: 7000 }",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(root, ".factory/run.yaml"),
      ["limits:", "  timeouts: { abortMs: 9000 }", ""].join("\n"),
    );
    const configs = loadConfigs(root);
    const step = configs.process.flows.custom!.steps[0]!;
    expect(step.timeouts).toEqual({ noProgressMs: 7000 });
    expect(configs.run.limits.timeouts).toEqual({ abortMs: 9000 });
    removeTreeSync(root);
  });
});
