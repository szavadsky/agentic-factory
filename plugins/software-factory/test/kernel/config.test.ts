import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import {
  ConfigError,
  loadConfigs,
  resolveGoalPaths,
  toLimits,
} from "../../src/kernel/config.js";
import { FIXTURE_PROCESS_DEFAULT } from "../helpers/fixture-process.js";
import { makeTmp } from "../helpers/tmp.js";
import { SHIPPED_TASK_TYPE_GROUPS, SHIPPED_TASK_TYPES } from "./helpers.js";

function tmpRepo(): string {
  return makeTmp("factory-config-");
}

function threeConfigLayersPart1() {
  it("defaults without files and resolves paths outside the repo", () => {
    const root = tmpRepo();
    const configs = loadConfigs(root, { iterations: 3 });
    expect(configs.repo.baseBranch).toBe("main");
    expect(configs.repo.artifactRoot).toBe(".factory/artifacts");
    expect(configs.run.limits.iterations).toBe(3);
    expect(
      configs.process.flows["implement-review"]!.steps[1]!.changeRequests,
    ).toBe(2);
    expect(configs.process.reminders).toBe(1);
    expect(configs.process.taskTypes).toEqual(SHIPPED_TASK_TYPES);
    expect(configs.process.taskTypeGroups).toEqual(SHIPPED_TASK_TYPE_GROUPS);
    expect(Object.keys(configs.process.taskTypeGroups ?? {})).toEqual([
      "delivery",
      "knowledge",
      "barrier",
    ]);
    expect(configs.process.hierarchy?.depth).toBe(2);
    const paths = resolveGoalPaths(configs, root, "demo");
    expect(paths.goalDir).toBe(path.join(root, ".factory/artifacts/demo"));
    expect(paths.goalCheckout.startsWith(root)).toBe(false);
    expect(paths.integrationBranch).toBe("factory/demo");
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function threeConfigLayersPart2() {
  it("keeps declared portability edges and refuses an unknown edge key", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    const run = path.join(root, ".factory/run.yaml");
    expect(loadConfigs(root).run.portability).toEqual([]);
    fs.writeFileSync(run, "portability: [{ from: agent-c, to: omp }]\n");
    expect(loadConfigs(root).run.portability).toEqual([
      { from: "agent-c", to: "omp" },
    ]);
    fs.writeFileSync(
      run,
      "portability: [{ from: agent-c, to: omp, how: quota }]\n",
    );
    expect(() => loadConfigs(root)).toThrow(ConfigError);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reads the quota window and its cap", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    const run = path.join(root, ".factory/run.yaml");
    expect(loadConfigs(root).run.quota).toEqual({
      resetMinutes: 300,
      perSubscription: {},
    });
    fs.writeFileSync(
      run,
      "quota: { resetMinutes: 45, maxResetMinutes: 600 }\n",
    );
    expect(loadConfigs(root).run.quota).toEqual({
      resetMinutes: 45,
      maxResetMinutes: 600,
      perSubscription: {},
    });
    fs.writeFileSync(run, "quota: { resetMinutes: 45, capMinutes: 600 }\n");
    expect(() => loadConfigs(root)).toThrow(ConfigError);
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function threeConfigLayersPart3() {
  it("refuses a task type kind outside spike and development", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      "taskTypes:\n  odd: { flow: implement-review, kind: task, schema: outcome }\n",
    );
    expect(() => loadConfigs(root)).toThrow(/taskTypes/);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses a task type naming an undeclared group and names both", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      "taskTypes:\n  stray: { flow: implement-review, kind: development, schema: outcome, group: ghost, useWhen: stray work }\n",
    );
    expect(() => loadConfigs(root)).toThrow(
      /taskTypes\.stray\.group.*task type "stray" names group "ghost"/,
    );
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses a task type with no group", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      "taskTypes:\n  loose: { flow: implement-review, kind: development, schema: outcome, useWhen: loose work }\n",
    );
    expect(() => loadConfigs(root)).toThrow(/taskTypes\.loose\.group/);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses a task type without a use-when", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      "taskTypes:\n  vague: { flow: implement-review, kind: development, schema: outcome }\n",
    );
    expect(() => loadConfigs(root)).toThrow(/taskTypes\.vague\.useWhen/);
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function nogitTaskTypes(): void {
  it("refuses a non-boolean nogit marker", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      "taskTypes:\n  odd: { flow: implement-review, kind: spike, schema: outcome, group: delivery, nogit: yes, useWhen: odd work }\n",
    );
    expect(() => loadConfigs(root)).toThrow(/taskTypes\.odd\.nogit/);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("accepts a nogit development type", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      "taskTypes:\n  odd: { flow: implement-review, kind: development, schema: outcome, group: delivery, nogit: true, useWhen: odd work }\n",
    );
    expect(loadConfigs(root).process.taskTypes.odd).toMatchObject({
      kind: "development",
      nogit: true,
    });
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function promoteTaskType(): void {
  it("refuses a promote task type that would merge", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      "taskTypes:\n  odd: { flow: implement-review, kind: development, schema: outcome, group: delivery, promote: true, useWhen: odd work }\n",
    );
    expect(() => loadConfigs(root)).toThrow(
      /promote task type needs kind spike/,
    );
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function threeConfigLayersPart4() {
  it("refuses a step that is both a review and a QA acceptance", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      [
        "flows:",
        "  ambiguous:",
        "    steps:",
        "      - id: implement",
        "        prompt: implementer",
        "        alias: implementer",
        "      - id: accept",
        "        prompt: reviewer",
        "        alias: reviewer",
        "        review: true",
        "        qa: true",
        "",
      ].join("\n"),
    );
    expect(() => loadConfigs(root)).toThrow(/either a review or a QA/);
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function threeConfigLayersPart5() {
  it("refuses an adjudicate step that is also a review or QA step", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      [
        "flows:",
        "  ambiguous:",
        "    steps:",
        "      - id: implement",
        "        prompt: implementer",
        "        alias: implementer",
        "      - id: review",
        "        prompt: reviewer",
        "        alias: reviewer",
        "        review: true",
        "      - id: adjudicate",
        "        prompt: adjudicator",
        "        alias: reviewer",
        "        adjudicate: all",
        "        review: true",
        "",
      ].join("\n"),
    );
    expect(() => loadConfigs(root)).toThrow(
      /an adjudicate step is neither a review nor a QA/,
    );
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function threeConfigLayersPart6() {
  it("refuses an adjudicate step that does not directly follow a review", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      [
        "flows:",
        "  misplaced:",
        "    steps:",
        "      - id: implement",
        "        prompt: implementer",
        "        alias: implementer",
        "      - id: adjudicate",
        "        prompt: adjudicator",
        "        alias: reviewer",
        "        adjudicate: last",
        "",
      ].join("\n"),
    );
    expect(() => loadConfigs(root)).toThrow(
      /an adjudicate step must directly follow a review step/,
    );
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function threeConfigLayersPart7() {
  it("refuses changeRequests on an adjudicate step", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      [
        "flows:",
        "  bounded:",
        "    steps:",
        "      - id: implement",
        "        prompt: implementer",
        "        alias: implementer",
        "      - id: review",
        "        prompt: reviewer",
        "        alias: reviewer",
        "        review: true",
        "      - id: adjudicate",
        "        prompt: adjudicator",
        "        alias: reviewer",
        "        adjudicate: all",
        "        changeRequests: 1",
        "",
      ].join("\n"),
    );
    expect(() => loadConfigs(root)).toThrow(
      /an adjudicate step takes no changeRequests/,
    );
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("switches the development implementer on retry", () => {
    const root = tmpRepo();
    const configs = loadConfigs(root);
    // Both development flows name the same second alias: a failed implement
    // turn moves to another model instead of repeating the one that failed.
    for (const flow of ["implement-review", "just-implement"] as const)
      expect(configs.process.flows[flow]!.steps[0]).toMatchObject({
        id: "implement",
        alias: "implementer",
        alternates: ["implementer-b"],
      });
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function threeConfigLayersPart9() {
  it("merges the package process default with a repo override", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      "flows:\n  implement-review:\n    steps:\n      - id: implement\n        prompt: implementer\n        alias: implementer\n      - id: review\n        prompt: reviewer\n        alias: reviewer\n        review: true\n        changeRequests: 4\nreminders: 0\nboundary:\n  architect: { prompt: architect, alias: boss }\n",
    );
    fs.writeFileSync(
      path.join(root, ".factory/run.yaml"),
      "aliases:\n  boss: { harness: fake, model: big }\nlimits: { iterations: 2 }\n",
    );
    const configs = loadConfigs(root);
    expect(
      configs.process.flows["implement-review"]!.steps[1]!.changeRequests,
    ).toBe(4);
    expect(configs.process.flows.spike!.steps[1]!.changeRequests).toBe(0);
    expect(configs.process.reminders).toBe(0);
    expect(configs.process.boundary.architect.alias).toBe("boss");
    // A boundary override retargets one step; the package default fills the rest.
    expect(configs.process.boundary.pm).toEqual({
      prompt: "pm",
      role: "pm",
      alias: "pm",
      deliverable: "task files",
    });
    expect(configs.run.aliases.boss!.model).toBe("big");
    expect(
      toLimits(configs).flows["implement-review"]!.steps[1]!.changeRequests,
    ).toBe(4);
    expect(toLimits(configs).iterations).toBe(2);
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function threeConfigLayersPart10() {
  it("keeps a change-request bound per review step", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      [
        "flows:",
        "  two-reviews:",
        "    steps:",
        "      - id: implement",
        "        prompt: implementer",
        "        alias: implementer",
        "      - id: review",
        "        prompt: reviewer",
        "        alias: reviewer",
        "        review: true",
        "        changeRequests: 0",
        "      - id: security",
        "        prompt: reviewer",
        "        alias: reviewer",
        "        review: true",
        "        changeRequests: 3",
        "",
      ].join("\n"),
    );
    const configs = loadConfigs(root);
    const steps = configs.process.flows["two-reviews"]!.steps;
    expect(steps.map((step) => step.changeRequests)).toEqual([undefined, 0, 3]);
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function threeConfigLayersPart11() {
  it("allows a checks step without a prompt or alias and retains changeRequests", () => {
    const root = tmpRepo();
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
        "      - id: checks",
        "        changeRequests: 1",
        "      - id: review",
        "        prompt: reviewer",
        "        alias: reviewer",
        "        review: true",
        "",
      ].join("\n"),
    );
    const configs = loadConfigs(root);
    const checks = configs.process.flows.custom!.steps.find(
      (s) => s.id === "checks",
    );
    expect(checks).toEqual({
      id: "checks",
      review: false,
      qa: false,
      changeRequests: 1,
    });
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function threeConfigLayersPart12() {
  it("loads a caller's process default for that load only, and the shipped one without the option", () => {
    const root = tmpRepo();
    const fixture = yaml.parse(
      fs.readFileSync(FIXTURE_PROCESS_DEFAULT, "utf8"),
    );
    const { "just-implement": justImplement, ...otherFlows } = fixture.flows;
    const processDefault = path.join(root, "process-default.yaml");
    fs.writeFileSync(
      processDefault,
      yaml.stringify({
        ...fixture,
        flows: { ...otherFlows, "caller-implement": justImplement },
      }),
    );
    const caller = loadConfigs(root, { processDefaultPath: processDefault });
    expect(Object.keys(caller.process.flows)).toContain("caller-implement");
    expect(caller.process.flows).not.toHaveProperty("just-implement");
    expect(
      caller.process.flows["caller-implement"]!.steps.map((step) => step.id),
    ).toEqual(["implement", "resolve"]);
    const shipped = loadConfigs(root);
    expect(shipped.process.flows).toHaveProperty("just-implement");
    expect(shipped.process.flows).not.toHaveProperty("caller-implement");
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function threeConfigLayersHierarchy() {
  it("defaults hierarchy depth to two when a caller process default omits it", () => {
    const root = tmpRepo();
    const fixture = yaml.parse(
      fs.readFileSync(FIXTURE_PROCESS_DEFAULT, "utf8"),
    );
    delete fixture.hierarchy;
    const processDefault = path.join(root, "process-default.yaml");
    fs.writeFileSync(processDefault, yaml.stringify(fixture));
    const configs = loadConfigs(root, { processDefaultPath: processDefault });
    expect(configs.process.hierarchy?.depth).toBe(2);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("keeps the package subarchitect prompt when a repo override lowers depth", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      "hierarchy: { depth: 1 }\n",
    );
    const configs = loadConfigs(root);
    expect(configs.process.hierarchy?.depth).toBe(1);
    expect(configs.process.hierarchy?.subarchitect.prompt).toBe("subarchitect");
    fs.rmSync(root, { recursive: true, force: true });
  });
}

describe("three config layers", () => {
  threeConfigLayersPart1();

  threeConfigLayersPart2();

  threeConfigLayersPart3();

  nogitTaskTypes();

  promoteTaskType();

  threeConfigLayersPart4();

  threeConfigLayersPart5();

  threeConfigLayersPart6();

  threeConfigLayersPart7();

  threeConfigLayersPart9();

  threeConfigLayersPart10();

  threeConfigLayersPart11();

  threeConfigLayersPart12();

  threeConfigLayersHierarchy();
});
