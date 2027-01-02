import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  architectureSchema,
  loadConfigs,
  resolveGoalPaths,
  toLimits,
} from "../../src/kernel/config.js";
import { makeTmp } from "../helpers/tmp.js";

function tmpRepo(): string {
  return makeTmp("factory-config-");
}

function threeConfigLayersPart12() {
  it("parses a step's alternates and refuses them without a step alias", () => {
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
        "        alternates: [implementer-backup, implementer-last]",
        "",
      ].join("\n"),
    );
    const steps = loadConfigs(root).process.flows.custom!.steps;
    expect(steps[0]!.alternates).toEqual([
      "implementer-backup",
      "implementer-last",
    ]);
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      [
        "flows:",
        "  custom:",
        "    steps:",
        "      - id: draft",
        "        alternates: [implementer-backup]",
        "",
      ].join("\n"),
    );
    expect(() => loadConfigs(root)).toThrow(
      /a step needs a prompt and an alias/,
    );
    removeTreeSync(root);
  });
}

function threeConfigLayersPart14() {
  it("refuses an architect return without its prompt", () => {
    expect(() =>
      architectureSchema.parse({
        planReview: { prompt: "review-architect" },
        reviewers: ["plan-reviewer"],
        architectReturn: "on-technical-concerns",
      }),
    ).toThrow(/needs a planReturn prompt/);
  });

  it("lets a repo retarget one architecture key without restating the rest", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      "architecture:\n  reviewers: [reviewer, plan-reviewer]\n",
    );
    const architecture = loadConfigs(root).process.architecture;
    expect(architecture.reviewers).toEqual(["reviewer", "plan-reviewer"]);
    expect(architecture.planReview.prompt).toBe("review-architect");
    removeTreeSync(root);
  });
}

function threeConfigLayersPart15() {
  it("refuses a step that names no alias", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      "flows:\n  custom:\n    steps:\n      - id: implement\n        prompt: implementer\n",
    );
    expect(() => loadConfigs(root)).toThrow(/prompt and an alias/);
    removeTreeSync(root);
  });

  it("refuses a step's different-model follow-up that names no alias", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/process.yaml"),
      "flows:\n  custom:\n    steps:\n      - id: implement\n        prompt: implementer\n        alias: implementer\n        followUp: { mode: different-model }\n",
    );
    expect(() => loadConfigs(root)).toThrow(
      /different-model follow-up needs an alias/,
    );
    removeTreeSync(root);
  });
}

function threeConfigLayersPart16() {
  it("reads a step's follow-up mode, alias and keepSession", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    const process = path.join(root, ".factory/process.yaml");
    fs.writeFileSync(
      process,
      "flows:\n  custom:\n    steps:\n      - id: implement\n        prompt: implementer\n        alias: implementer\n        followUp: { mode: different-model, alias: implementer-b, keepSession: true }\n",
    );
    expect(loadConfigs(root).process.flows.custom!.steps[0]!.followUp).toEqual({
      mode: "different-model",
      alias: "implementer-b",
      keepSession: true,
    });
    fs.writeFileSync(
      process,
      "flows:\n  custom:\n    steps:\n      - id: implement\n        prompt: implementer\n        alias: implementer\n        followUp: { keepSession: true }\n",
    );
    expect(() => loadConfigs(root)).toThrow(
      /keepSession needs a different-model/,
    );
    removeTreeSync(root);
  });

  it("warns about a boundary step the kernel does not run", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    const overrideFile = path.join(root, ".factory/process.yaml");
    fs.writeFileSync(
      overrideFile,
      "boundary:\n  reviewer: { prompt: reviewer, alias: reviewer }\n",
    );
    const configs = loadConfigs(root);
    expect(configs.process.boundary.architect).toBeDefined();
    const warnings = configs.configWarnings ?? [];
    expect(warnings).toContainEqual(
      expect.objectContaining({
        file: overrideFile,
        message: expect.stringContaining("reviewer"),
        scope: "warning",
      }),
    );
    removeTreeSync(root);
  });
}

function threeConfigLayersPart17() {
  it("warns about a repo process file that still carries itemTurns", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    const override = path.join(root, ".factory/process.yaml");
    fs.writeFileSync(override, "itemTurns: 8\n");
    const configs = loadConfigs(root);
    expect(configs.configWarnings ?? []).toContainEqual(
      expect.objectContaining({
        file: override,
        key: "itemTurns",
        message: expect.stringContaining("unknown key"),
        scope: "warning",
      }),
    );
    removeTreeSync(root);
  });

  it("keeps alias timeouts partial per tier with legacy spellings", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/run.yaml"),
      [
        "aliases:",
        "  architect: { harness: fake, model: big }",
        "  implementer: { harness: fake, model: small, timeouts: { responseMs: 4000, noProgressMs: 5000, abortMs: 9000 } }",
        "  legacy: { harness: fake, model: tiny, timeouts: { idleMs: 7000, wallMs: 8000 } }",
        "",
      ].join("\n"),
    );
    const configs = loadConfigs(root);
    // Absent on the alias: the defaults fill in when the turn resolves.
    expect(configs.run.aliases.architect!.timeouts).toBeUndefined();
    expect(configs.run.aliases.implementer!.timeouts).toEqual({
      responseMs: 4000,
      noProgressMs: 5000,
      abortMs: 9000,
    });
    expect(configs.run.aliases.legacy!.timeouts).toEqual({
      noProgressMs: 7000,
      abortMs: 8000,
    });
    removeTreeSync(root);
  });
}

function threeConfigLayersPart18() {
  it("maps the optional iteration USD brake into the typed limits", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    const runYaml = path.join(root, ".factory/run.yaml");
    fs.writeFileSync(runYaml, "limits: { iterations: 1, iterationUsd: 2.5 }\n");
    expect(toLimits(loadConfigs(root)).iterationUsd).toBe(2.5);
    fs.writeFileSync(runYaml, "limits: { iterations: 1 }\n");
    expect(toLimits(loadConfigs(root)).iterationUsd).toBeUndefined();
    fs.writeFileSync(runYaml, "limits: { iterations: 1, iterationUsd: 0 }\n");
    expect(() => loadConfigs(root)).toThrow(/iterationUsd/);
    removeTreeSync(root);
  });

  it("maps the optional iteration subscription-use cap and refuses invalid values", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    const runYaml = path.join(root, ".factory/run.yaml");
    fs.writeFileSync(
      runYaml,
      "limits: { iterations: 1, subscriptionUse: 9, iterationSubscriptionUse: 3 }\n",
    );
    const limits = toLimits(loadConfigs(root));
    expect(limits.subscriptionUse).toBe(9);
    expect(limits.iterationSubscriptionUse).toBe(3);
    fs.writeFileSync(runYaml, "limits: { iterations: 1 }\n");
    expect(
      toLimits(loadConfigs(root)).iterationSubscriptionUse,
    ).toBeUndefined();
    for (const bad of ["0", "-1", "1.5"]) {
      fs.writeFileSync(
        runYaml,
        `limits: { iterations: 1, iterationSubscriptionUse: ${bad} }\n`,
      );
      expect(() => loadConfigs(root)).toThrow(/iterationSubscriptionUse/);
    }
    removeTreeSync(root);
  });

  it("maps limits.parkAmends and refuses a negative bound", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    const runYaml = path.join(root, ".factory/run.yaml");
    fs.writeFileSync(runYaml, "limits: { iterations: 1, parkAmends: 2 }\n");
    expect(toLimits(loadConfigs(root)).parkAmends).toBe(2);
    fs.writeFileSync(runYaml, "limits: { iterations: 1, parkAmends: -1 }\n");
    expect(() => loadConfigs(root)).toThrow(/parkAmends/);
    removeTreeSync(root);
  });
}

function threeConfigLayersPart19() {
  it("maps wallMinutes and the optional turn/iteration minute knobs independently", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    const runYaml = path.join(root, ".factory/run.yaml");
    fs.writeFileSync(
      runYaml,
      "limits: { iterations: 1, turnMinutes: 5, iterationMinutes: 7 }\n",
    );
    const iterOnly = toLimits(loadConfigs(root));
    expect(iterOnly.turnMinutes).toBe(5);
    expect(iterOnly.iterationWallMs).toBe(7 * 60_000);
    expect(iterOnly.launchWallMs).toBeUndefined();
    fs.writeFileSync(runYaml, "limits: { iterations: 1, wallMinutes: 3 }\n");
    const launchOnly = toLimits(loadConfigs(root));
    expect(launchOnly.launchWallMs).toBe(3 * 60_000);
    expect(launchOnly.iterationWallMs).toBeUndefined();
    fs.writeFileSync(
      runYaml,
      "limits: { iterations: 1, wallMinutes: 3, iterationMinutes: 7 }\n",
    );
    const both = toLimits(loadConfigs(root));
    expect(both.launchWallMs).toBe(3 * 60_000);
    expect(both.iterationWallMs).toBe(7 * 60_000);
    fs.writeFileSync(runYaml, "limits: { iterations: 1, turnMinutes: 0 }\n");
    expect(() => loadConfigs(root)).toThrow(/turnMinutes/);
    fs.writeFileSync(
      runYaml,
      "limits: { iterations: 1, iterationMinutes: 0 }\n",
    );
    expect(() => loadConfigs(root)).toThrow(/iterationMinutes/);
    removeTreeSync(root);
  });
}

function threeConfigLayersPart20() {
  it("parses run semaphores and overallSemaphore", () => {
    const root = tmpRepo();
    expect(loadConfigs(root).run.limits.overallSemaphore).toBeUndefined();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    const runYaml = path.join(root, ".factory/run.yaml");
    fs.writeFileSync(
      runYaml,
      "semaphores:\n  - { name: all-turns, max: 3 }\nlimits: { iterations: 1, overallSemaphore: all-turns }\n",
    );
    const configs = loadConfigs(root);
    expect(configs.run.semaphores).toEqual([{ name: "all-turns", max: 3 }]);
    expect(configs.run.limits.overallSemaphore).toBe("all-turns");
    removeTreeSync(root);
  });
}

function threeConfigLayersPart21() {
  it("parses alias subscriptions and cross-harness fallback tiers", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/run.yaml"),
      [
        "harnesses: { worker: { acpx: { agent: worker } } }",
        "aliases:",
        "  implementer: { harness: worker, model: m, subscription: go,",
        "    fallbacks: [{ harness: agent-c, model: g, effort: high, subscription: ag }] }",
        "limits: { iterations: 1 }",
        "",
      ].join("\n"),
    );
    const alias = loadConfigs(root).run.aliases.implementer!;
    expect(alias.subscription).toBe("go");
    expect(alias.fallbacks).toEqual([
      { harness: "agent-c", model: "g", effort: "high", subscription: "ag" },
    ]);
    removeTreeSync(root);
  });

  it("parses a fallback that names another alias and refuses a mixed tier", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    const runYaml = path.join(root, ".factory/run.yaml");
    const config = (fallbacks: string): string =>
      [
        "harnesses: { worker: { acpx: { agent: worker } } }",
        "aliases:",
        "  backup: { harness: worker, model: m, subscription: go }",
        `  implementer: { harness: worker, model: p, fallbacks: [${fallbacks}] }`,
        "limits: { iterations: 1 }",
        "",
      ].join("\n");
    fs.writeFileSync(runYaml, config("{ alias: backup }"));
    expect(loadConfigs(root).run.aliases.implementer!.fallbacks).toEqual([
      { alias: "backup" },
    ]);
    fs.writeFileSync(runYaml, config("{ alias: backup, model: m }"));
    expect(() => loadConfigs(root)).toThrow(/fallbacks\.0/);
    removeTreeSync(root);
  });
}

function threeConfigLayersPart22() {
  it("rejects an unsafe goal name", () => {
    const root = tmpRepo();
    const configs = loadConfigs(root);
    expect(() => resolveGoalPaths(configs, root, "BadName")).toThrow(
      /kebab-case/,
    );
    removeTreeSync(root);
  });

  it("allows gate format", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/repo.yaml"),
      [
        "gates:",
        "  - id: test-junit",
        "    command: echo test",
        "    format: { junit: junit.xml }",
        "  - id: test-regex",
        "    command: echo test",
        "    format:",
        "      regex:",
        "        - pattern: '^FAILED (?<rule>\\S+)$'",
        "",
      ].join("\n"),
    );
    const configs = loadConfigs(root);
    const format0 = configs.repo.gates[0]?.format;
    const format1 = configs.repo.gates[1]?.format;
    expect(format0).toBeDefined();
    expect(format0).toEqual({ junit: "junit.xml" });
    expect(format1).toBeDefined();
    expect(format1).toEqual({
      regex: [{ pattern: "^FAILED (?<rule>\\S+)$" }],
    });
    removeTreeSync(root);
  });
}

function threeConfigLayersPart23() {
  it("accepts only retry intervals that stay a positive finite millisecond cooldown", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    const runYaml = path.join(root, ".factory/run.yaml");
    const loadRetry = (seconds: string) => {
      fs.writeFileSync(
        runYaml,
        `limits: { iterations: 1, infraRetrySeconds: ${seconds} }\n`,
      );
      return toLimits(loadConfigs(root)).infraRetryMs;
    };
    expect(loadRetry("0.001")).toBe(1);
    const largest = loadRetry(String(Number.MAX_SAFE_INTEGER / 1000))!;
    expect(Number.isFinite(largest)).toBe(true);
    expect(largest).toBeGreaterThan(0);
    // Rounds to 0 ms, overflows to Infinity, or is outside the bounds.
    for (const refused of ["0.0001", "0", "1.0e+306", "1.0e+13", ".inf"]) {
      expect(() => loadRetry(refused)).toThrow(/infraRetrySeconds/);
    }
    removeTreeSync(root);
  });
}

describe("three config layers", () => {
  threeConfigLayersPart12();

  threeConfigLayersPart14();

  threeConfigLayersPart15();

  threeConfigLayersPart16();

  threeConfigLayersPart17();

  threeConfigLayersPart18();

  threeConfigLayersPart19();

  threeConfigLayersPart20();

  threeConfigLayersPart21();

  threeConfigLayersPart22();

  threeConfigLayersPart23();
});
