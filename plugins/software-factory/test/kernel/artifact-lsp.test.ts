import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import {
  installLspConfig,
  turnLspConfigPath,
} from "../../src/harness/omp/lsp.js";
import {
  artifactLspConfig,
  artifactLspConfigPath,
  lspGlobPath,
  writeArtifactLsp,
} from "../../src/kernel/artifact-lsp.js";
import { runGoal } from "../../src/kernel/launch.js";
import {
  kernelStepOutcomeSchema,
  outcomeSchemaPathFor,
} from "../../src/kernel/outcome-schemas.js";
import { outcomeSchema } from "../../src/kernel/types.js";
import { kernelSchemaFiles } from "../helpers/kernel-schema-files.js";
import { testPriceSource } from "../helpers/price-source.js";
import { cleanup, makeGoal } from "./e2e-helpers.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";

let root: string;
let goalDir: string;
let recordsDir: string;

beforeEach(() => {
  root = makeTmp("artifact-lsp-");
  goalDir = path.join(root, ".factory", "artifacts", "demo");
  recordsDir = path.join(root, ".records", "demo");
  fs.mkdirSync(path.join(goalDir, "tasks"), { recursive: true });
  fs.writeFileSync(path.join(goalDir, "class.yaml"), "class: bigger\n");
  fs.writeFileSync(
    path.join(goalDir, "tasks", "demo.md"),
    "---\nslug: demo\n---\n",
  );
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

interface ServerConfig {
  disabled?: boolean;
  command?: string;
  args?: string[];
  fileTypes?: string[];
  rootMarkers?: string[];
  settings?: {
    yaml?: {
      validate?: boolean;
      schemaStore?: { enable?: boolean };
      schemas?: Record<string, string[]>;
    };
  };
}

function servers(dir: string): Record<string, ServerConfig> {
  const config = JSON.parse(
    fs.readFileSync(artifactLspConfigPath(dir), "utf8"),
  ) as { servers: Record<string, ServerConfig> };
  return config.servers;
}

describe("artifact LSP", () => {
  artifactLSPPart1();
  artifactLSPPart2();
});

describe("launch provisioning", () => {
  it("writes the schemas and config into the goal before the first turn", async () => {
    const goal = makeGoal({
      runYaml: [
        "aliases:",
        "  architect: { harness: fake, model: fake-architect }",
        "  pm: { harness: fake, model: fake-pm }",
        "  digest: { harness: fake, model: fake-digest }",
        "  implementer: { harness: fake, model: fake-impl }",
        "  implementer-b: { harness: fake, model: fake-impl-b }",
        "  researcher: { harness: fake, model: fake-research }",
        "  reviewer: { harness: fake, model: fake-review }",
        "  qa: { harness: fake, model: fake-qa }",
        "  steward: { harness: fake, model: fake-steward }",
        "  plan-checker: { harness: fake, model: fake-check }",
        "  intent: { harness: fake, model: fake-intent }",
        "  plan-reviewer: { harness: fake, model: fake-plan-review }",
        "  pack-preparer: { harness: fake, model: fake-pack-prep }",
        "lsp: true",
        "limits: { iterations: 1 }",
        "",
      ].join("\n"),
    });
    try {
      const harness = withKernelRoleFallbacks(new FakeHarness({ id: "fake" }));
      harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "auth" } }),
        { fallback: true },
      );
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: harness },
        priceSource: testPriceSource(goal.repo.dir),
      });
      expect(result.stop).toBe("infra");

      const config = artifactLspConfigPath(goal.goalDir);
      expect(fs.existsSync(config)).toBe(true);
      expect(fs.readdirSync(path.join(goal.goalDir, "schemas"))).toHaveLength(
        kernelSchemaFiles().length,
      );
      const parsed = JSON.parse(fs.readFileSync(config, "utf8")) as {
        servers: Record<string, { fileTypes?: string[] }>;
      };
      expect(parsed.servers["factory-artifacts"]?.fileTypes).toEqual([
        ".yaml",
        ".yml",
      ]);
      expect(parsed.servers["factory-task-frontmatter"]?.fileTypes).toEqual([
        ".md",
      ]);
    } finally {
      cleanup(goal);
    }
  }, 60_000);

  it("writes a flow-declared outcome mapping before any record exists", async () => {
    const runYaml = [
      "aliases:",
      "  architect: { harness: fake, model: fake-architect }",
      "  pm: { harness: fake, model: fake-pm }",
      "  digest: { harness: fake, model: fake-digest }",
      "  implementer: { harness: fake, model: fake-impl }",
      "  implementer-b: { harness: fake, model: fake-impl-b }",
      "  researcher: { harness: fake, model: fake-research }",
      "  reviewer: { harness: fake, model: fake-review }",
      "  qa: { harness: fake, model: fake-qa }",
      "  steward: { harness: fake, model: fake-steward }",
      "  plan-checker: { harness: fake, model: fake-check }",
      "  intent: { harness: fake, model: fake-intent }",
      "  plan-reviewer: { harness: fake, model: fake-plan-review }",
      "  pack-preparer: { harness: fake, model: fake-pack-prep }",
      "lsp: true",
      "limits: { iterations: 1 }",
      "",
    ].join("\n");
    const processYaml = [
      "flows:",
      "  implement-review:",
      "    steps:",
      "      - id: implement",
      "        prompt: implementer",
      "        alias: implementer",
      "      - id: qa",
      "        prompt: qa",
      "        alias: qa",
      "        qa: true",
      "        outcomePath: a/b/c/qa.yaml",
      "      - id: review",
      "        prompt: reviewer",
      "        alias: reviewer",
      "        review: true",
      "",
    ].join("\n");
    const goal = makeGoal({ runYaml, processYaml });
    try {
      const harness = withKernelRoleFallbacks(new FakeHarness({ id: "fake" }));
      harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "auth" } }),
        { fallback: true },
      );
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: harness },
        priceSource: testPriceSource(goal.repo.dir),
      });
      expect(result.stop).toBe("infra");
      const parsed = JSON.parse(
        fs.readFileSync(artifactLspConfigPath(goal.goalDir), "utf8"),
      ) as { servers: Record<string, ServerConfig> };
      const schemas =
        parsed.servers["factory-artifacts"]?.settings?.yaml?.schemas ?? {};
      const outcomeSchema = path.join(
        goal.goalDir,
        "schemas",
        "outcome.schema.json",
      );
      expect(schemas[outcomeSchema]).toContain(
        `${lspGlobPath(path.resolve(goal.recordsDir))}/**/a/b/c/qa.yaml`,
      );
    } finally {
      cleanup(goal);
    }
  }, 60_000);

  it("generates the task schema from the launch's effective field files", async () => {
    const goal = makeGoal();
    try {
      const slugField = path.join(
        goal.repo.dir,
        ".factory/prompts/include/fields/task/slug.md",
      );
      fs.mkdirSync(path.dirname(slugField), { recursive: true });
      fs.writeFileSync(slugField, "REPO SLUG OVERRIDE\n");

      const harness = withKernelRoleFallbacks(new FakeHarness({ id: "fake" }));
      harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "auth" } }),
        { fallback: true },
      );
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: harness },
        priceSource: testPriceSource(goal.repo.dir),
      });
      expect(result.stop).toBe("infra");

      const taskSchema = JSON.parse(
        fs.readFileSync(
          path.join(goal.goalDir, "schemas", "task.schema.json"),
          "utf8",
        ),
      ) as { properties?: Record<string, { description?: string }> };
      expect(taskSchema.properties?.slug?.description).toBe(
        "REPO SLUG OVERRIDE",
      );
    } finally {
      cleanup(goal);
    }
  }, 60_000);
});

async function writesEveryKernelSchemaOneConfigPart1() {
  const written = await writeArtifactLsp(goalDir, recordsDir);

  expect(fs.readdirSync(path.join(goalDir, "schemas")).sort()).toEqual(
    kernelSchemaFiles(),
  );
  expect(written.schemas).toHaveLength(kernelSchemaFiles().length);
  expect(written.config).toBe(artifactLspConfigPath(goalDir));
  expect(fs.existsSync(written.config)).toBe(true);

  const config = servers(goalDir);
  // The built-in yamlls entry would double-validate with the schema store.
  expect(config.yamlls).toEqual({ disabled: true });
  const yaml = config["factory-artifacts"]!;
  expect(yaml.fileTypes).toEqual([".yaml", ".yml"]);
  expect(yaml.command).toBe("bun");
  expect(yaml.args).toHaveLength(3);
  expect(yaml.args?.[0]).toEndWith(
    path.join("src", "harness", "lsp", "yaml-server.ts"),
  );
  expect(fs.existsSync(yaml.args?.[0] ?? "")).toBe(true);
  expect(yaml.args?.slice(1)).toEqual([
    "yaml-language-server@2.0.0",
    "--stdio",
  ]);
  expect(yaml.rootMarkers).toEqual(["."]);
  expect(yaml.settings?.yaml?.validate).toBe(true);
  // No schema-store network fetches at agent time.
  expect(yaml.settings?.yaml?.schemaStore?.enable).toBe(false);

  const schemas = yaml.settings?.yaml?.schemas ?? {};
  const entries = Object.entries(schemas);
  expect(entries).toHaveLength(4);
  for (const [schema, globs] of entries) {
    expect(path.isAbsolute(schema)).toBe(true);
    expect(fs.existsSync(schema)).toBe(true);
    expect(globs.length).toBeGreaterThan(0);
    expect(path.isAbsolute(globs[0]!)).toBe(true);
    for (const glob of globs) expect(glob).not.toContain("\\");
  }
  const byName = Object.fromEntries(
    entries.map(([schema, globs]) => [path.basename(schema), globs[0]]),
  );
  expect(byName["outcome.schema.json"]).toBe(
    `${lspGlobPath(recordsDir)}/**/outcome.yaml`,
  );
  expect(
    schemas[path.join(goalDir, "schemas", "outcome.schema.json")],
  ).toContain(`${lspGlobPath(recordsDir)}/**/outcome/*.yaml`);

  return { config, yaml, byName };
}

async function writesEveryKernelSchemaOneConfigPart2(
  scope: Awaited<ReturnType<typeof writesEveryKernelSchemaOneConfigPart1>>,
) {
  const { byName, yaml, config } = scope;
  expect(byName["hold.schema.json"]).toBe(
    `${lspGlobPath(goalDir)}/mailbox/holds/*.yaml`,
  );
  expect(byName["class.schema.json"]).toBe(
    `${lspGlobPath(goalDir)}/class.yaml`,
  );
  expect(byName["infra.schema.json"]).toBe(
    `${lspGlobPath(goalDir)}/infra.yaml`,
  );

  // Markdown is the frontmatter server's job: yamlls would parse the body
  // as a second YAML document and false-report every task file.
  expect(yaml.fileTypes).not.toContain(".md");

  const task = config["factory-task-frontmatter"]!;
  expect(task.fileTypes).toEqual([".md"]);
  expect(task.command).toBe(process.execPath);
  expect(task.args?.[0]).toEndWith(
    path.join("src", "harness", "lsp", "frontmatter.ts"),
  );
  expect(fs.existsSync(task.args?.[0] ?? "")).toBe(true);
}

function artifactLSPPart1() {
  it("writes every kernel schema and one config into the artifact folder", async () => {
    const scope1 = await writesEveryKernelSchemaOneConfigPart1();
    await writesEveryKernelSchemaOneConfigPart2(scope1);
  });

  it("adds a step-declared outcome path to the outcome schema", async () => {
    const record = path.join(recordsDir, "00001-i1-qa-r1");
    fs.mkdirSync(record, { recursive: true });
    fs.writeFileSync(
      path.join(record, "started.yaml"),
      "outcomePath: verdicts/qa.yaml\n",
    );
    await writeArtifactLsp(goalDir, recordsDir);
    const schema = path.join(goalDir, "schemas", "outcome.schema.json");
    const schemas =
      servers(goalDir)["factory-artifacts"]?.settings?.yaml?.schemas;
    expect(schemas?.[schema]).toContain(
      `${lspGlobPath(record)}/verdicts/qa.yaml`,
    );
  });

  it("maps a flow-declared outcome path before any record exists", async () => {
    await writeArtifactLsp(goalDir, recordsDir, ["a/b/c/qa.yaml"]);
    const schema = path.join(goalDir, "schemas", "outcome.schema.json");
    const schemas =
      servers(goalDir)["factory-artifacts"]?.settings?.yaml?.schemas;
    expect(schemas?.[schema]).toContain(
      `${lspGlobPath(path.resolve(recordsDir))}/**/a/b/c/qa.yaml`,
    );
  });

  it("normalizes Windows artifact paths to slash-separated LSP globs", () => {
    expect(lspGlobPath("C:\\goal\\records\\outcome.yaml")).toBe(
      "c:/goal/records/outcome.yaml",
    );
    expect(lspGlobPath("D:\\records\\outcome.yaml")).toBe(
      "d:/records/outcome.yaml",
    );
    expect(lspGlobPath("C:\\project (copy)\\outcome.yaml")).toBe(
      "c:/project \\(copy\\)/outcome.yaml",
    );
    expect(lspGlobPath("C:\\brackets [x]\\star*name\\outcome.yaml")).toBe(
      "c:/brackets \\[x\\]/star\\*name/outcome.yaml",
    );
    expect(lspGlobPath("C:\\Team #1\\outcome.yaml")).toBe(
      "c:/Team %231/outcome.yaml",
    );
    expect(lspGlobPath("\\\\SERVER\\Share\\Team #1\\outcome.yaml")).toBe(
      "//server/Share/Team %231/outcome.yaml",
    );
    expect(lspGlobPath("\\\\server\\share\\goal\\class.yaml")).toBe(
      "//server/share/goal/class.yaml",
    );
    expect(lspGlobPath("/tmp/goal/class.yaml")).toBe("/tmp/goal/class.yaml");
  });

  it("writes canonical schema keys and URI paths for a hash directory", async () => {
    const hashRoot = makeTmp("goal #1 (copy)-");
    try {
      const hashGoalDir = path.join(hashRoot, ".factory", "artifacts", "demo");
      const hashRecordsDir = path.join(hashRoot, ".records", "demo");
      fs.mkdirSync(hashGoalDir, { recursive: true });
      fs.writeFileSync(path.join(hashGoalDir, "class.yaml"), "class: bigger\n");
      await writeArtifactLsp(hashGoalDir, hashRecordsDir);
      const schemas =
        servers(hashGoalDir)["factory-artifacts"]?.settings?.yaml?.schemas ??
        {};
      expect(
        Object.keys(schemas).some(
          (key) => key.startsWith("file://") && key.includes("%23"),
        ),
      ).toBe(true);
      expect(
        Object.keys(schemas).some((key) => key.includes("outcome.schema.json")),
      ).toBe(true);
      for (const [schema, globs] of Object.entries(schemas)) {
        if (!schema.includes("outcome.schema.json")) continue;
        for (const glob of globs) {
          expect(glob).toContain("%231");
          expect(glob).toContain("\\(copy\\)");
        }
      }
    } finally {
      fs.rmSync(hashRoot, { recursive: true, force: true });
    }
  });

  it("writes identical content when the launch repeats", async () => {
    await writeArtifactLsp(goalDir, recordsDir);
    const first = fs.readFileSync(artifactLspConfigPath(goalDir), "utf8");
    await writeArtifactLsp(goalDir, recordsDir);
    expect(fs.readFileSync(artifactLspConfigPath(goalDir), "utf8")).toBe(first);
    expect(artifactLspConfig(goalDir, recordsDir)).toEqual(
      artifactLspConfig(goalDir, recordsDir),
    );
  });

  it("installs the canonical config into the turn cwd, byte-identical", async () => {
    const { config } = await writeArtifactLsp(goalDir, recordsDir);
    const cwd = path.join(root, "task-worktree");
    fs.mkdirSync(cwd, { recursive: true });

    const target = await installLspConfig(cwd, config);
    expect(target).toBe(turnLspConfigPath(cwd));
    expect(fs.readFileSync(target, "utf8")).toBe(
      fs.readFileSync(config, "utf8"),
    );
    // A user's own omp config keeps its precedence and is never touched.
    const userConfig = path.join(cwd, ".omp", "lsp.json");
    expect(target).not.toBe(userConfig);

    // A second install leaves the file alone (no churn on every turn).
    const before = fs.statSync(target).mtimeMs;
    await installLspConfig(cwd, config);
    expect(fs.statSync(target).mtimeMs).toBe(before);
  });
}

function artifactLSPPart2() {
  it("refuses to overwrite a tracked .omp/.lsp.json", async () => {
    const { config } = await writeArtifactLsp(goalDir, recordsDir);
    const cwd = path.join(root, "tracked-worktree");
    fs.mkdirSync(path.join(cwd, ".omp"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".omp", ".lsp.json"), "user config\n");
    const init = Bun.spawnSync(["git", "init", "-q", cwd], {
      windowsHide: true,
    });
    expect(init.exitCode).toBe(0);
    const add = Bun.spawnSync(["git", "-C", cwd, "add", ".omp/.lsp.json"], {
      windowsHide: true,
    });
    expect(add.exitCode).toBe(0);

    await expect(installLspConfig(cwd, config)).rejects.toThrow(/is tracked/);
    expect(fs.readFileSync(path.join(cwd, ".omp", ".lsp.json"), "utf8")).toBe(
      "user config\n",
    );
  });

  it("fails loudly when the canonical config is missing", async () => {
    const cwd = path.join(root, "task-worktree");
    fs.mkdirSync(cwd, { recursive: true });
    await expect(
      installLspConfig(cwd, path.join(root, "absent.json")),
    ).rejects.toThrow(/ENOENT/);
    expect(fs.existsSync(turnLspConfigPath(cwd))).toBe(false);
  });
}

describe("narrowed outcome schemas", () => {
  it("writes each contract's schema and resolves the step's file, with the generic fallback", async () => {
    const { schemas } = await writeArtifactLsp(goalDir, recordsDir);
    const dir = path.dirname(schemas[0]!);
    const pm = outcomeSchemaPathFor(kernelStepOutcomeSchema("pm"), dir);
    expect(pm).toBe(path.join(goalDir, "schemas", "outcome-pm.schema.json"));
    expect(fs.existsSync(pm)).toBe(true);
    const narrowed = JSON.parse(fs.readFileSync(pm, "utf8")) as {
      properties?: Record<string, unknown>;
    };
    expect(narrowed.properties?.steerRoutes).toBeDefined();
    expect(narrowed.properties?.verdict).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "outcome-packprep.schema.json"))).toBe(
      true,
    );
    const generic = outcomeSchemaPathFor(outcomeSchema, dir);
    expect(generic).toBe(path.join(dir, "outcome.schema.json"));
    expect(fs.existsSync(generic)).toBe(true);
  });
});
