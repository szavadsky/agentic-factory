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

  it("keeps plain gates valid and rejects the retired serial key", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/repo.yaml"),
      ["gates:", "  - id: unit", "    command: echo unit", ""].join("\n"),
    );
    const configs = loadConfigs(root);
    expect(configs.repo.gates).toEqual([{ id: "unit", command: "echo unit" }]);
    fs.writeFileSync(
      path.join(root, ".factory/repo.yaml"),
      [
        "gates:",
        "  - id: unit",
        "    command: echo unit",
        "    serial: [database]",
        "",
      ].join("\n"),
    );
    expect(() => loadConfigs(root)).toThrow(/serial/);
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
  it("rejects an env dir outside the worktree and a name that is not a variable", () => {
    const cases = [
      ["{ TMPDIR: /tmp/shared }", /worktree-relative/],
      ["{ TMPDIR: ../shared }", /worktree-relative/],
      ["{ TMPDIR: ~/shared }", /worktree-relative/],
      ["{ 1BAD: .cache }", /gates\.0\.env/],
    ] as const;
    for (const [env, message] of cases) {
      const root = tmpRepo();
      fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
      fs.writeFileSync(
        path.join(root, ".factory/repo.yaml"),
        [
          "gates:",
          "  - id: unit",
          "    command: echo unit",
          `    env: ${env}`,
          "",
        ].join("\n"),
      );
      expect(() => loadConfigs(root)).toThrow(message);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects worktree-root gate env dirs while allowing subdirectories", () => {
    for (const dir of [".", "./", ".//", "./.", ".\\"]) {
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
      let caught: unknown;
      try {
        loadConfigs(root);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ConfigError);
      const message = (caught as Error).message;
      expect(message).toContain("gates.0.env.TMPDIR");
      expect(message).toContain(dir);
      fs.rmSync(root, { recursive: true, force: true });
    }

    const parentEscapeRoot = tmpRepo();
    fs.mkdirSync(path.join(parentEscapeRoot, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(parentEscapeRoot, ".factory/repo.yaml"),
      [
        "gates:",
        "  - id: unit",
        "    command: echo unit",
        "    env: { TMPDIR: a/.. }",
        "",
      ].join("\n"),
    );
    expect(() => loadConfigs(parentEscapeRoot)).toThrow(/worktree-relative/);
    fs.rmSync(parentEscapeRoot, { recursive: true, force: true });

    for (const dir of [".cache/gate", "./.cache/gate"]) {
      const okRoot = tmpRepo();
      fs.mkdirSync(path.join(okRoot, ".factory"), { recursive: true });
      fs.writeFileSync(
        path.join(okRoot, ".factory/repo.yaml"),
        [
          "gates:",
          "  - id: unit",
          "    command: echo unit",
          `    env: { TMPDIR: ${JSON.stringify(dir)} }`,
          "",
        ].join("\n"),
      );
      const configs = loadConfigs(okRoot);
      expect(configs.repo.gates[0]?.env).toEqual({ TMPDIR: dir });
      fs.rmSync(okRoot, { recursive: true, force: true });
    }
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

function threeConfigLayersPart26() {
  it("parses the harness env allowlist and defaults it empty", () => {
    const root = tmpRepo();
    expect(loadConfigs(root).run.envAllowlist).toEqual([]);
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/run.yaml"),
      ["envAllowlist:", "  - FAKE_API_KEY", ""].join("\n"),
    );
    expect(loadConfigs(root).run.envAllowlist).toEqual(["FAKE_API_KEY"]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reports an invalid sessions.retention as a finding", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/run.yaml"),
      "sessions: { retention: forever }\n",
    );
    let error: unknown;
    try {
      loadConfigs(root);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect(
      (error as ConfigError).findings.some(
        (finding) => finding.key === "sessions.retention",
      ),
    ).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function threeConfigLayersPart27() {
  it("accepts a native harness entry that carries only opaque options", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/run.yaml"),
      [
        "harnesses:",
        "  omp:",
        "    options:",
        "      memory: { backend: off }",
        "    compaction: { enabled: true }",
        "",
      ].join("\n"),
    );
    expect(loadConfigs(root).run.harnesses!.omp!.options).toEqual({
      memory: { backend: "off" },
    });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses a harness entry with no binding, binary or options", () => {
    const root = tmpRepo();
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory/run.yaml"),
      ["harnesses:", "  omp:", "    compaction: { enabled: true }", ""].join(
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
        "aliases:",
        "  implementer: { harness: omp, model: p, subscription: go,",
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

function threeConfigLayersPart30() {
  it("ships the noqa flow and task type for docs-only work without QA", () => {
    const root = tmpRepo();
    const configs = loadConfigs(root);
    const flow = configs.process.flows.noqa!;
    expect(flow.steps).toEqual([
      {
        id: "implement",
        prompt: "implementer",
        role: "implementer",
        alias: "implementer",
        schema: "implement",
        alternates: ["implementer-b"],
        unfinishedPrompt: "unfinished-turn",
        review: false,
        qa: false,
      },
      {
        id: "review",
        prompt: "reviewer",
        role: "codereviewer",
        alias: "reviewer",
        review: true,
        qa: false,
        changeRequests: 2,
        deliverable: "verdict",
      },
      {
        id: "resolve",
        prompt: "steward",
        role: "steward",
        alias: "steward",
        review: false,
        qa: false,
      },
    ]);
    expect(flow.steps.some((step) => step.qa)).toBe(false);
    expect(configs.process.taskTypes.noqa).toMatchObject({
      flow: "noqa",
      kind: "development",
      schema: "outcome",
      nogit: false,
      promote: false,
    });
    expect(configs.process.taskTypes.noqa!.useWhen).toContain("docs-only");
    expect(configs.process.taskTypes.noqa!.useWhen).toContain("escalation");
    fs.rmSync(root, { recursive: true, force: true });
  });
}

describe("three config layers", () => {
  threeConfigLayersPart23();

  threeConfigLayersPart24();

  threeConfigLayersPart25();

  threeConfigLayersPart26();

  threeConfigLayersPart27();

  threeConfigLayersPart28();

  threeConfigLayersPart29();

  threeConfigLayersPart30();
});
