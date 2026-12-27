import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import { ConfigError, loadConfigs } from "../../src/kernel/config.js";

function tmpRepo(): string {
  return makeTmp("factory-config-");
}

function threeConfigLayersPart23() {
  it("rejects a junit report path outside the worktree", () => {
    for (const junit of ["/tmp/junit.xml", "../junit.xml", "~/junit.xml"]) {
      const root = tmpRepo();
      fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
      fs.writeFileSync(
        path.join(root, ".factory/repo.yaml"),
        [
          "gates:",
          "  - id: unit",
          "    command: echo unit",
          `    format: { junit: "${junit}" }`,
          "",
        ].join("\n"),
      );
      expect(() => loadConfigs(root)).toThrow(
        /junit path must be worktree-relative/,
      );
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps plain gates valid", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/repo.yaml"),
      ["gates:", "  - id: unit", "    command: echo unit", ""].join("\n"),
    );
    const configs = loadConfigs(root);
    expect(configs.repo.gates).toEqual([{ id: "unit", command: "echo unit" }]);
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function threeConfigLayersPart24() {
  it("parses declared gate semaphores and per-worktree env dirs", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/repo.yaml"),
      [
        "semaphores:",
        "  - { name: database, max: 1 }",
        "  - { name: port, max: 1 }",
        "gates:",
        "  - id: integration",
        "    command: echo integration",
        "    semaphores: [database, port]",
        "    env: { TMPDIR: .cache/gate, CACHE_DIR: .cache/components }",
        "",
      ].join("\n"),
    );
    const configs = loadConfigs(root);
    expect(configs.repo.gates).toEqual([
      {
        id: "integration",
        command: "echo integration",
        semaphores: ["database", "port"],
        env: { TMPDIR: ".cache/gate", CACHE_DIR: ".cache/components" },
      },
    ]);
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function threeConfigLayersPart25() {
  it("loads env dirs unchanged and rejects a name that is not a variable", () => {
    const dirs = [
      "/tmp/shared",
      "../shared",
      "~/shared",
      ".",
      "./",
      ".//",
      "./.",
      ".\\",
      "a/..",
      ".cache/gate",
      "./.cache/gate",
    ];
    for (const dir of dirs) {
      const root = tmpRepo();
      fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
      fs.writeFileSync(
        path.join(root, ".factory/repo.yaml"),
        [
          "gates:",
          "  - id: unit",
          "    command: echo unit",
          `    env: { TMPDIR: ${JSON.stringify(dir)} }`,
          "",
        ].join("\n"),
      );
      const configs = loadConfigs(root);
      expect(configs.repo.gates[0]?.env).toEqual({ TMPDIR: dir });
      fs.rmSync(root, { recursive: true, force: true });
    }

    const invalidRoot = tmpRepo();
    fs.mkdirSync(path.join(invalidRoot, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(invalidRoot, ".factory/repo.yaml"),
      [
        "gates:",
        "  - id: unit",
        "    command: echo unit",
        "    env: { 1BAD: .cache }",
        "",
      ].join("\n"),
    );
    expect(() => loadConfigs(invalidRoot)).toThrow(/gates\.0\.env/);
    fs.rmSync(invalidRoot, { recursive: true, force: true });
  });

  it("defaults sessions.retention to short with no run file", () => {
    const root = tmpRepo();
    const configs = loadConfigs(root);
    expect(configs.run.sessions.retention).toBe("short");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("parses an explicit sessions.retention of long", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/run.yaml"),
      "sessions: { retention: long }\n",
    );
    const configs = loadConfigs(root);
    expect(configs.run.sessions.retention).toBe("long");
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function threeConfigLayersPart27() {
  it("loads process options on a bound harness entry", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/run.yaml"),
      [
        "harnesses:",
        "  worker:",
        "    acpx: { agent: worker, compact: true }",
        "    options:",
        "      env: { BACKEND: off }",
        "    compaction: { enabled: true }",
        "",
      ].join("\n"),
    );
    expect(loadConfigs(root).run.harnesses!.worker!.options).toEqual({
      env: { BACKEND: "off" },
    });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses a harness entry with no binding, binary or options", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/run.yaml"),
      ["harnesses:", "  worker:", "    compaction: { enabled: true }", ""].join(
        "\n",
      ),
    );
    let error: unknown;
    try {
      loadConfigs(root);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).report).toContain(
      "needs an acpx binding, a binary override or options",
    );
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function threeConfigLayersPart28() {
  it("requires an acpx usage command to be an adapter slash command", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    const runYaml = path.join(root, ".factory/run.yaml");
    const run = (command: string) =>
      [
        "harnesses:",
        "  agent-a:",
        "    acpx:",
        "      agent: agent-a",
        `      usage: { command: "${command}" }`,
        "    compaction: { enabled: false, reason: no compact command }",
        "",
      ].join("\n");

    fs.writeFileSync(runYaml, run("session"));
    let error: unknown;
    try {
      loadConfigs(root);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).findings).toContainEqual(
      expect.objectContaining({
        key: "harnesses.agent-a.acpx.usage.command",
        message: expect.stringMatching(/leading \//),
      }),
    );

    fs.writeFileSync(runYaml, run("/session"));
    expect(
      loadConfigs(root).run.harnesses!["agent-a"]!.acpx!.usage!.command,
    ).toBe("/session");
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function threeConfigLayersPart29() {
  it("parses a sharesPool fallback and refuses one that also names a subscription", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    const runYaml = path.join(root, ".factory/run.yaml");
    const run = (tier: string) =>
      [
        "harnesses: { worker: { acpx: { agent: worker } } }",
        "aliases:",
        "  implementer: { harness: worker, model: p, subscription: go,",
        `    fallbacks: [${tier}] }`,
        "limits: { iterations: 1 }",
        "",
      ].join("\n");

    fs.writeFileSync(runYaml, run("{ model: m, sharesPool: true }"));
    expect(loadConfigs(root).run.aliases.implementer!.fallbacks).toEqual([
      { model: "m", sharesPool: true },
    ]);

    fs.writeFileSync(
      runYaml,
      run("{ model: m, subscription: go, sharesPool: true }"),
    );
    let error: unknown;
    try {
      loadConfigs(root);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).findings).toContainEqual(
      expect.objectContaining({
        key: "aliases.implementer.fallbacks.0",
        message: expect.stringMatching(/both subscription and sharesPool/),
      }),
    );
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function legacyResolvePromptNormalization() {
  it("normalizes only the legacy stock steward prompt on resolve steps", () => {
    const root = tmpRepo();
    try {
      fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
      fs.writeFileSync(
        path.join(root, ".factory/process.yaml"),
        [
          "flows:",
          "  legacy:",
          "    steps:",
          "      - id: implement",
          "        prompt: implementer",
          "        alias: implementer",
          "      - id: resolve",
          "        prompt: steward",
          "        role: resolver-role",
          "        alias: implementer",
          "  custom:",
          "    steps:",
          "      - id: implement",
          "        prompt: implementer",
          "        alias: implementer",
          "      - id: resolve",
          "        prompt: my-resolve",
          "        alias: implementer",
          "",
        ].join("\n"),
      );
      const configs = loadConfigs(root);
      expect(
        configs.process.flows.legacy?.steps.find(
          (step) => step.id === "resolve",
        ),
      ).toMatchObject({
        prompt: "resolve",
        role: "resolver-role",
        alias: "implementer",
      });
      expect(
        configs.process.flows.custom?.steps.find(
          (step) => step.id === "resolve",
        )?.prompt,
      ).toBe("my-resolve");
      expect(configs.process.boundary.steward?.prompt).toBe("steward");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

describe("three config layers", () => {
  threeConfigLayersPart23();

  threeConfigLayersPart24();

  threeConfigLayersPart25();

  threeConfigLayersPart27();

  threeConfigLayersPart28();

  threeConfigLayersPart29();

  legacyResolvePromptNormalization();
});
