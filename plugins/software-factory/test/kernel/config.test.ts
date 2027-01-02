import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  loadConfigs,
  resolveGoalPaths,
  toLimits,
} from "../../src/kernel/config.js";
import { redStep } from "../../src/kernel/flow-steps.js";
import { FIXTURE_PROCESS_DEFAULT } from "../helpers/fixture-process.js";
import { makeTmp } from "../helpers/tmp.js";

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
    const paths = resolveGoalPaths(configs, root, "demo");
    expect(paths.goalDir).toBe(path.join(root, ".factory/artifacts/demo"));
    expect(paths.goalCheckout.startsWith(root)).toBe(false);
    expect(paths.integrationBranch).toBe("factory/demo");
    removeTreeSync(root);
  });
}

function threeConfigLayersPart2() {
  it("keeps declared portability edges", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    const run = path.join(root, ".factory/run.yaml");
    expect(loadConfigs(root).run.portability).toEqual([]);
    fs.writeFileSync(run, "portability: [{ from: agent-c, to: worker }]\n");
    expect(loadConfigs(root).run.portability).toEqual([
      { from: "agent-c", to: "worker" },
    ]);
    removeTreeSync(root);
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
    removeTreeSync(root);
  });
}

function threeConfigLayersPart3() {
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
    removeTreeSync(root);
  });
}

function nogitTaskTypes(): void {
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
    removeTreeSync(root);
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
    removeTreeSync(root);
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
    removeTreeSync(root);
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
    removeTreeSync(root);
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
    removeTreeSync(root);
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
      /an adjudicate step takes no changes/,
    );
    removeTreeSync(root);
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
    const configs = loadConfigs(root, {
      processDefaultPath: FIXTURE_PROCESS_DEFAULT,
    });
    const merged = configs.process.flows["implement-review"]!.steps;
    expect(merged.map((step) => step.id)).toEqual([
      "implement",
      "qa",
      "review",
    ]);
    expect(merged.find((step) => step.id === "review")!.changes?.max).toBe(4);
    expect(merged.find((step) => step.id === "qa")!.changes?.max).toBe(2);
    expect(configs.process.flows.spike!.steps[1]!.changes?.max).toBe(0);
    expect(configs.process.reminders).toBe(0);
    expect(configs.process.boundary.architect.alias).toBe("boss");
    // A boundary override retargets one step; the fixture default fills the rest.
    expect(configs.process.boundary.pm).toEqual({
      prompt: "pm",
      alias: "pm",
      deliverable: "task files",
      role: "pm",
    });
    expect(configs.run.aliases.boss!.model).toBe("big");
    expect(
      toLimits(configs).flows["implement-review"]!.steps.find(
        (step) => step.id === "review",
      )!.changes?.max,
    ).toBe(4);
    expect(toLimits(configs).iterations).toBe(2);
    removeTreeSync(root);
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
    expect(steps.map((step) => step.changes?.max)).toEqual([undefined, 0, 3]);
    removeTreeSync(root);
  });
}

function threeConfigLayersPart11() {
  it("keeps a legacy promptless checks step readable as the red bound", () => {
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
    const flow = loadConfigs(root).process.flows.custom!;
    expect(flow.steps.map((step) => step.id)).toEqual(["implement", "review"]);
    expect(flow.steps[0]!.changes?.max).toBe(1);
    expect(redStep(flow)?.id).toBe("implement");
    removeTreeSync(root);
  });

  it("requires a prompt and alias on every configured step", () => {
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
        "      - id: draft",
        "        review: true",
        "",
      ].join("\n"),
    );
    expect(() => loadConfigs(root)).toThrow(
      /a step needs a prompt and an alias/,
    );
    removeTreeSync(root);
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
    ).toEqual(["implement"]);
    expect(caller.process.flows["caller-implement"]!.on?.conflict?.id).toBe(
      "resolve",
    );
    const shipped = loadConfigs(root);
    expect(shipped.process.flows).toHaveProperty("just-implement");
    expect(shipped.process.flows).not.toHaveProperty("caller-implement");
    removeTreeSync(root);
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
    removeTreeSync(root);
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
    removeTreeSync(root);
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
