import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { z } from "zod";
import { dispatch } from "../../src/cli/dispatch.js";
import { loadRunConfig } from "../../src/kernel/config.js";
import { kernelSchemaFiles } from "../helpers/kernel-schema-files.js";
import { makeTmp } from "../helpers/tmp.js";

async function runSchemas(args: string[]): Promise<{
  code: number;
  out: string;
  err: string;
}> {
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    const code = await dispatch(["schemas", ...args]);
    return { code, out: logs.join("\n"), err: errors.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

function withTmp(fn: (root: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const root = makeTmp("factory-schemas-");
    try {
      await fn(root);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

interface JsonSchema {
  $schema?: string;
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean;
  enum?: unknown[];
}

const RUN_CONFIG_FIXTURES = path.resolve(
  import.meta.dir,
  "../fixtures/run-configs",
);

describe("factory schemas", () => {
  factorySchemasPart1();
  factorySchemasPart2();
});

function expectKernelSchemaContent(out: string) {
  const task = JSON.parse(
    fs.readFileSync(path.join(out, "task.schema.json"), "utf8"),
  ) as JsonSchema;
  expect(task.$schema).toContain("json-schema.org");
  expect(task.type).toBe("object");
  expect(task.required).toContain("slug");
  expect(task.required).toContain("title");
  // Input mode: a field the parser defaults stays optional for editors.
  expect(task.required).not.toContain("kind");
  // The exported schema refuses what the parser refuses.
  expect(task.additionalProperties).toBe(false);
  expect(task.properties?.after).toBeUndefined();
  expect(task.properties?.relatedIntentSlugs).toBeDefined();
  expect(task.required).not.toContain("relatedIntentSlugs");
  const taskValidator = z.fromJSONSchema(task as ExportedSchema);
  expect(
    taskValidator.safeParse({ slug: "demo", title: "Demo", replaces: [" "] })
      .success,
  ).toBe(false);
  expect(
    taskValidator.safeParse({
      slug: "demo",
      title: "Demo",
      replaces: ["old-task"],
    }).success,
  ).toBe(true);

  const outcome = JSON.parse(
    fs.readFileSync(path.join(out, "outcome.schema.json"), "utf8"),
  ) as JsonSchema;
  expect(outcome.properties?.status?.enum).toContain("done");

  const qa = JSON.parse(
    fs.readFileSync(path.join(out, "qa.schema.json"), "utf8"),
  ) as JsonSchema;
  expect(qa.properties?.status?.enum).toContain("done");
  expect(qa.properties?.qa).toBeDefined();

  const hold = JSON.parse(
    fs.readFileSync(path.join(out, "hold.schema.json"), "utf8"),
  ) as JsonSchema;
  expect(hold.required).toEqual(expect.arrayContaining(["slugs", "goal"]));

  const gate = JSON.parse(
    fs.readFileSync(path.join(out, "gate.schema.json"), "utf8"),
  ) as JsonSchema;
  expect(gate.required).toEqual(["rev", "typecheck", "tests", "at"]);
  expect(gate.properties?.typecheck?.enum).toEqual(["pass", "fail"]);
  expect(gate.additionalProperties).toBe(false);

  const status = JSON.parse(
    fs.readFileSync(path.join(out, "status.schema.json"), "utf8"),
  ) as JsonSchema;
  expect(status.additionalProperties).toBe(false);
  expect(status.required).toEqual(
    expect.arrayContaining([
      "goal",
      "status",
      "tasks",
      "distance",
      "cost",
      "work",
    ]),
  );
  expect(status.properties?.status?.enum).toEqual([
    "active",
    "done",
    "blocked",
  ]);
  const record = JSON.parse(
    fs.readFileSync(path.join(out, "record.schema.json"), "utf8"),
  ) as JsonSchema;
  expect(record.required).toEqual(
    expect.arrayContaining([
      "seq",
      "iteration",
      "step",
      "round",
      "actor",
      "startedAt",
    ]),
  );
  expect(record.properties?.cause).toBeDefined();
  expect(record.properties?.outcome).toBeDefined();
  expect(record.additionalProperties).toBe(false);
}

function factorySchemasPart1() {
  it(
    "writes every kernel schema as JSON Schema into a new directory",
    withTmp(async (root) => {
      const out = path.join(root, "editor", "schemas");
      const result = await runSchemas(["--out", out]);
      expect(result.code).toBe(0);
      expect(result.err).toBe("");
      expect(fs.readdirSync(out).sort()).toEqual(kernelSchemaFiles());

      expectKernelSchemaContent(out);
    }),
  );

  it(
    "exports the authored run layer while the loader stays resolved and strict",
    withTmp(async (root) => {
      const out = path.join(root, "schemas");
      expect((await runSchemas(["--out", out])).code).toBe(0);
      expectAuthoredRunLayer(out, root);
    }),
  );

  it("requires an output directory", async () => {
    const result = await runSchemas([]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("schemas requires --out <dir>");
  });
}

type ExportedSchema = Parameters<typeof z.fromJSONSchema>[0];

/** The run schema parsed back from the file `factory schemas` wrote. */
function exportedRunSchema(out: string): ExportedSchema {
  return JSON.parse(
    fs.readFileSync(path.join(out, "run.schema.json"), "utf8"),
  ) as ExportedSchema;
}

/**
 * A run file is one layer: it names its base, may state only what it changes,
 * and deletes an inherited key with `null`. The loader still validates the
 * merged config, so the export never loosens a launch.
 */
function expectAuthoredRunLayer(out: string, root: string): void {
  const validator = z.fromJSONSchema(exportedRunSchema(out));
  const accepts = (value: unknown): boolean =>
    validator.safeParse(value).success;

  expect(accepts({ extends: "base.yaml" })).toBe(true);
  expect(accepts({ aliases: { pm: { model: "m" } } })).toBe(true);
  expect(
    accepts({ aliases: { pm: { harness: "fake", fallbacks: null } } }),
  ).toBe(true);
  expect(accepts({ aliases: { pm: null }, scouts: null })).toBe(true);

  // Strict everywhere: an unknown key is a typo, not an inherited value.
  expect(accepts({ bogus: true })).toBe(false);
  expect(accepts({ aliases: { pm: { bogus: true } } })).toBe(false);
  // `null` removes a key; it is not an array entry.
  expect(accepts({ aliases: { pm: { fallbacks: [null] } } })).toBe(false);
  expect(accepts({ extends: "" })).toBe(false);
  expect(accepts({ extends: 7 })).toBe(false);

  // Without a base the layer above is no config: the loader names the field.
  const partial = path.join(root, "partial.yaml");
  fs.writeFileSync(partial, "aliases:\n  pm: { model: m }\n", "utf8");
  expect(() => loadRunConfig(partial)).toThrow(/aliases\.pm\.harness/);

  // A typo in an overlay still fails the merged config's strict schema.
  fs.writeFileSync(
    path.join(root, "base.yaml"),
    "aliases:\n  pm: { harness: fake, model: base }\n",
    "utf8",
  );
  const unknown = path.join(root, "unknown.yaml");
  fs.writeFileSync(
    unknown,
    [
      "extends: base.yaml",
      "aliases:",
      "  pm: { harness: fake, model: m, bogus: true }",
      "",
    ].join("\n"),
    "utf8",
  );
  expect(() => loadRunConfig(unknown)).toThrow(/Unrecognized key/);
}

interface RunConfigFixtureProbe {
  out: string;
  configs: string[];
  failures: string[];
}

/** Writes the schemas once and returns each rejection of a fixture config. */
async function runConfigFixtureProbe(
  root: string,
): Promise<RunConfigFixtureProbe> {
  const out = path.join(root, "schemas");
  expect((await runSchemas(["--out", out])).code).toBe(0);
  // The written file, not the schema it came from: an editor reads this.
  const validator = z.fromJSONSchema(exportedRunSchema(out));
  const configs = fs
    .readdirSync(RUN_CONFIG_FIXTURES)
    .filter((name) => name.endsWith(".yaml"))
    .sort();
  const failures: string[] = [];
  for (const name of configs) {
    const config = yaml.parse(
      fs.readFileSync(path.join(RUN_CONFIG_FIXTURES, name), "utf8"),
    );
    const result = validator.safeParse(config);
    if (!result.success) {
      const issue = result.error.issues[0]!;
      failures.push(
        `${name}: ${issue.path.join(".") || "(root)"}: ${issue.message}`,
      );
    }
  }
  return { out, configs, failures };
}

/** Every fixture config is a file the exported schema accepts. */
function validatesEveryRunConfigFixture(): void {
  it(
    "validates every run-config fixture against the exported run schema",
    withTmp(async (root) => {
      const { configs, failures } = await runConfigFixtureProbe(root);
      expect(failures).toEqual([]);
      // A fixture the gate never loads is no coverage at all.
      expect(configs.length).toBeGreaterThan(0);
      expect(configs).toEqual(
        expect.arrayContaining(["base.yaml", "variant.yaml"]),
      );
    }),
  );
}

/** Artifact LSP reaches omp through the base config every overlay inherits. */
function carriesInheritedArtifactLsp(): void {
  it(
    "carries artifact LSP in the base config every overlay inherits",
    withTmp(async (root) => {
      const { out } = await runConfigFixtureProbe(root);
      const base = yaml.parse(
        fs.readFileSync(path.join(RUN_CONFIG_FIXTURES, "base.yaml"), "utf8"),
      ) as Record<string, unknown>;
      // The overlay states only what it changes: `lsp` is inherited, so
      // every fixture config keeps LSP on without restating it.
      expect(base.lsp).toBe(true);
      const configs = fs
        .readdirSync(RUN_CONFIG_FIXTURES)
        .filter((name) => name.endsWith(".yaml"))
        .sort();
      expect(configs.length).toBeGreaterThan(0);
      const off: string[] = [];
      for (const name of configs) {
        if (!loadRunConfig(path.join(RUN_CONFIG_FIXTURES, name)).lsp) {
          off.push(name);
        }
      }
      expect(off).toEqual([]);
      // The written schema is what an editor validates the key against.
      const run = JSON.parse(
        fs.readFileSync(path.join(out, "run.schema.json"), "utf8"),
      ) as JsonSchema;
      expect(run.properties?.lsp).toBeDefined();
    }),
  );
}

function factorySchemasPart2() {
  describe("factory schemas: run-config fixtures", () => {
    validatesEveryRunConfigFixture();
    carriesInheritedArtifactLsp();
  });
}
