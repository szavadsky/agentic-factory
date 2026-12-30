import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { makeCause } from "../../src/kernel/cause.js";
import {
  hierarchyOverrideSchema,
  hierarchySchema,
} from "../../src/kernel/config/flow-schema.js";
import { loadProcessConfig } from "../../src/kernel/config.js";
import { drainAllows } from "../../src/kernel/dispatch-admit.js";
import type { DispatchState } from "../../src/kernel/dispatch-types.js";
import { LiveSteerSessions } from "../../src/kernel/sessions.js";
import type { Cause, KernelRuntime } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { makeTmp } from "../helpers/tmp.js";
import { task } from "./helpers.js";

/** A dispatch state carrying only the drain fields the predicate reads. */
function state(overrides: {
  drain?: Cause;
  epicDrains?: Map<string, Cause>;
  started?: string[];
}): DispatchState {
  return {
    runtime: {} as KernelRuntime,
    opts: { ...noBound },
    iteration: 1,
    taskTurnsStarted: 0,
    planCheckFindings: [],
    running: new Map(),
    started: new Set(overrides.started ?? []),
    infra: new Map(),
    infraConsultedSlugs: new Set(),
    cancelled: false,
    drain: overrides.drain,
    epicDrains: overrides.epicDrains ?? new Map(),
    epicConsultsInFlight: new Set(),
    boundarySteers: new Set(),
    seenSteers: new Set(),
    holds: [],
    liveSteers: new LiveSteerSessions(),
    sleep: async () => {},
    now: Date.now,
    launchStartedAt: 0,
    launchSeqAfter: 0,
  };
}

function epicDrain(epic: string): Map<string, Cause> {
  return new Map([[epic, makeCause("steer", `${epic} marked urgent`)]]);
}

function goalDrain(): Cause {
  return makeCause("boundary", "iteration turn limit reached");
}

function refusesPart1(): void {
  it("refuses every unstarted task on a goal drain, goal-level or epic", () => {
    const drained = state({ drain: goalDrain() });
    expect(drainAllows(drained, task("goal-level"))).toBe(false);
    expect(drainAllows(drained, task("epic-task", { epic: "e1" }))).toBe(false);
  });

  it("refuses only that epic's unstarted tasks on an epic drain", () => {
    const drained = state({ epicDrains: epicDrain("e1") });
    expect(drainAllows(drained, task("a", { epic: "e1" }))).toBe(false);
    expect(drainAllows(drained, task("b", { epic: "e2" }))).toBe(true);
  });

  it("leaves a goal-level task to the goal drain alone", () => {
    const drained = state({ epicDrains: epicDrain("e1") });
    expect(drainAllows(drained, task("goal-level"))).toBe(true);
  });
}

function refusesPart2(): void {
  it("lets a started task finish its flow under either drain", () => {
    const goalDrained = state({ drain: goalDrain(), started: ["a"] });
    expect(drainAllows(goalDrained, task("a", { epic: "e1" }))).toBe(true);
    const epicDrained = state({
      epicDrains: epicDrain("e1"),
      started: ["b"],
    });
    expect(drainAllows(epicDrained, task("b", { epic: "e1" }))).toBe(true);
  });

  it("allows everything when no drain is set", () => {
    const open = state({});
    expect(drainAllows(open, task("a", { epic: "e1" }))).toBe(true);
    expect(drainAllows(open, task("goal-level"))).toBe(true);
  });
}

function flagSchemaPart(): void {
  it("defaults the parallel-flow flag to false in the hierarchy schema", () => {
    const parsed = hierarchySchema.parse({
      depth: 2,
      subarchitect: { prompt: "subarchitect" },
    });
    expect(parsed.allowParallelArchitectFlows).toBe(false);
  });

  it("passes the flag through the hierarchy override without the restated prompt", () => {
    const parsed = hierarchyOverrideSchema.parse({
      allowParallelArchitectFlows: true,
    });
    expect(parsed.allowParallelArchitectFlows).toBe(true);
    expect(parsed.depth).toBeUndefined();
  });

  it("merges the flag from the repo process override over the package default", () => {
    const root = makeTmp("factory-parallel-flag-");
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    const override = path.join(root, ".factory/process.yaml");
    expect(loadProcessConfig(root).hierarchy?.allowParallelArchitectFlows).toBe(
      false,
    );
    fs.writeFileSync(
      override,
      "hierarchy: { allowParallelArchitectFlows: true }\n",
    );
    const merged = loadProcessConfig(root).hierarchy;
    expect(merged?.allowParallelArchitectFlows).toBe(true);
    expect(merged?.depth).toBe(2);
    expect(merged?.subarchitect.prompt).toBe("subarchitect");
    removeTreeSync(root);
  });
}

describe("drain allows", () => {
  refusesPart1();
  refusesPart2();
  flagSchemaPart();
});
