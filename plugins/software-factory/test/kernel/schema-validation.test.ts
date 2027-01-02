import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { writeKernelSchemas } from "../../src/kernel/schemas.js";
import { runSchemaCheck, type SchemaRun } from "../helpers/schema-run.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";
import { runValidate } from "../helpers/validate.js";

const PACKAGE_ROOT = path.join(import.meta.dir, "..", "..");

/**
 * A fake ops repo: `.factory` state beside a package checkout. Each case
 * writes one invalid schema-enforced file and expects the gate to fail
 * naming it; the valid fixture expects a green run.
 */
let root: string;

const write = (rel: string, content: string): void =>
  writeTmpFile(root, rel, content);

function factory(rel: string): string {
  return path.join(root, ".factory", rel);
}

const VALID_TASK = `---
slug: demo.task
title: Demo task
kind: task
flow: implement-review
deps: []
scope:
  - "src/**"
---

done when: the demo works
`;

const TYPED_TASK = `---
slug: demo.task
title: Demo task
type: spike
deps: []
scope:
  - "src/**"
---

done when: the demo works
`;

const VALID_OUTCOME =
  "version: 2\nending:\n  ending: integrate\nsummary: landed\n";
const VALID_HOLD = "slugs: [demo.task]\ngoal: false\n";

beforeAll(() => {
  root = makeTmp("schema-validation-");
  write(".factory/repo.yaml", "baseBranch: main\n");
  write(".factory/run.yaml", "aliases: {}\n");
  write(".factory/artifacts/demo/tasks/demo.task.md", VALID_TASK);
  write(".factory/artifacts/demo/class.yaml", "class: task\nslug: demo.task\n");
  write(".factory/artifacts/demo/mailbox/holds/steer-1.yaml", VALID_HOLD);
  write(
    ".factory/artifacts/demo/records/00001-i1-demo.task-implement-r1/outcome.yaml",
    VALID_OUTCOME,
  );
});

afterAll(() => {
  removeTreeSync(root);
});

function freshCase(mutate?: () => void): void {
  removeTreeSync(path.join(root, ".factory"));
  removeTreeSync(path.join(root, "bootstrap"));
  write(".factory/repo.yaml", "baseBranch: main\n");
  write(".factory/run.yaml", "aliases: {}\n");
  write(".factory/artifacts/demo/tasks/demo.task.md", VALID_TASK);
  write(".factory/artifacts/demo/class.yaml", "class: task\nslug: demo.task\n");
  write(".factory/artifacts/demo/mailbox/holds/steer-1.yaml", VALID_HOLD);
  write(
    ".factory/artifacts/demo/records/00001-i1-demo.task-implement-r1/outcome.yaml",
    VALID_OUTCOME,
  );
  mutate?.();
}

async function validRun(): Promise<SchemaRun> {
  return runSchemaCheck(PACKAGE_ROOT, {
    FACTORY_REPO_ROOT: root,
    // Unset: the tree root falls back to the artifact checkout, so the
    // single-root cases below also pin the direct-run default.
    FACTORY_TREE_ROOT: undefined,
    FACTORY_RUN_CONFIG: undefined,
  });
}

describe("schema validation", () => {
  schemaValidationPart1();
  schemaValidationPart2();
  schemaValidationPart3();
  schemaValidationInfra();
  schemaValidationPart4();
  schemaValidationGeneratedSchemas();
});

describe("schema validation: one check list", () => {
  it.skipIf(process.platform === "win32")(
    "reports a task exactly as factory validate does",
    async () => {
      freshCase(() => {
        write(
          ".factory/artifacts/demo/tasks/demo.task.md",
          VALID_TASK.replace("deps: []", "deps:\n  - demo.other"),
        );
        write(
          ".factory/artifacts/demo/tasks/demo.other.md",
          VALID_TASK.replace("demo.task", "demo.other").replace(
            "deps: []",
            "deps:\n  - demo.task",
          ),
        );
      });
      const gate = await validRun();
      expect(gate.code).toBe(1);
      const gateFinding = gate.output
        .split("\n")
        .find((line) => line.includes("dependency cycle"));
      expect(gateFinding).toBeDefined();
      if (gateFinding === undefined) throw new Error("no cycle finding");

      const validated = await runValidate(
        path.join(root, ".factory/artifacts/demo/tasks/demo.task.md"),
      );
      expect(validated.code).toBe(1);
      expect(validated.err.split("\n")).toContain(gateFinding);
    },
  );
});

function schemaValidationPart1() {
  it.skipIf(process.platform === "win32")(
    "passes a fully valid repo tree",
    async () => {
      freshCase();
      const result = await validRun();
      expect(result.code).toBe(0);
      // Eight items: package process.yaml and harness profiles, repo/run config, task, class, hold
      // and outcome. noteChecked increments only after the schema accepts one.
      expect(result.output).toContain("8 schema-enforced file(s) valid");
    },
  );

  it.skipIf(process.platform === "win32")(
    "passes a task file that names a configured type",
    async () => {
      freshCase(() =>
        write(".factory/artifacts/demo/tasks/demo.task.md", TYPED_TASK),
      );
      const result = await validRun();
      expect(result.code).toBe(0);
      expect(result.output).toContain("8 schema-enforced file(s) valid");
    },
  );

  it("fails on an invalid harness tool config and names the file", async () => {
    freshCase(() =>
      write(
        ".factory/harness/tool-a.yaml",
        "acpx: { agent: tool-a, typo: 1 }\n",
      ),
    );
    const result = await validRun();
    expect(result.code).toBe(1);
    expect(result.output).toContain(factory("harness/tool-a.yaml"));
  });

  it("fails on an invalid repo config and names the file", async () => {
    freshCase(() => write(".factory/repo.yaml", "baseBranch: 42\n"));
    const result = await validRun();
    expect(result.code).toBe(1);
    expect(result.output).toContain(factory("repo.yaml"));
  });

  it("fails on an invalid run config and names the file", async () => {
    freshCase(() => write(".factory/run.yaml", "aliases: 7\n"));
    const result = await validRun();
    expect(result.code).toBe(1);
    expect(result.output).toContain(factory("run.yaml"));
  });

  it("does not read the tree's bootstrap run library", async () => {
    freshCase(() => write("bootstrap/run/broken.yaml", "aliases: 7\n"));
    const result = await validRun();
    expect(result.code).toBe(0);
    expect(result.output).not.toContain(
      path.join(root, "bootstrap", "run", "broken.yaml"),
    );
  });
}

function schemaValidationPart2() {
  it("fails on an invalid FACTORY_RUN_CONFIG and names it", async () => {
    freshCase(() => write("ops/current.yaml", "aliases: 7\n"));
    const result = await runSchemaCheck(PACKAGE_ROOT, {
      FACTORY_REPO_ROOT: root,
      FACTORY_TREE_ROOT: undefined,
      FACTORY_RUN_CONFIG: path.join(root, "ops", "current.yaml"),
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain(path.join(root, "ops", "current.yaml"));
  });

  it.skipIf(process.platform === "win32")(
    "fails on a task file whose slug does not match its name",
    async () => {
      freshCase(() =>
        write(
          ".factory/artifacts/demo/tasks/demo.task.md",
          VALID_TASK.replace("slug: demo.task", "slug: other.task"),
        ),
      );
      const result = await validRun();
      expect(result.code).toBe(1);
      expect(result.output).toContain(path.join(root, ".factory", "artifacts"));
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails on a dependency cycle across task files",
    async () => {
      freshCase(() => {
        write(
          ".factory/artifacts/demo/tasks/demo.task.md",
          VALID_TASK.replace("deps: []", "deps:\n  - demo.other"),
        );
        write(
          ".factory/artifacts/demo/tasks/demo.other.md",
          VALID_TASK.replace("demo.task", "demo.other").replace(
            "deps: []",
            "deps:\n  - demo.task",
          ),
        );
      });
      const result = await validRun();
      expect(result.code).toBe(1);
      expect(result.output).toContain("dependency cycle");
    },
  );
}

function schemaValidationPart3() {
  it.skipIf(process.platform === "win32")(
    "fails on an invalid class.yaml and names the file",
    async () => {
      freshCase(() =>
        write(".factory/artifacts/demo/class.yaml", "class: huge\n"),
      );
      const result = await validRun();
      expect(result.code).toBe(1);
      expect(result.output).toContain(factory("artifacts/demo/class.yaml"));
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails on an invalid outcome and names the file",
    async () => {
      freshCase(() =>
        write(
          ".factory/artifacts/demo/records/00001-i1-demo.task-implement-r1/outcome.yaml",
          "version: 2\nstatus: shipped\n",
        ),
      );
      const result = await validRun();
      expect(result.code).toBe(1);
      expect(result.output).toContain(
        factory(
          "artifacts/demo/records/00001-i1-demo.task-implement-r1/outcome.yaml",
        ),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails on an invalid hold file and names it",
    async () => {
      freshCase(() =>
        write(
          ".factory/artifacts/demo/mailbox/holds/steer-1.yaml",
          "slugs: demo.task\ngoal: false\n",
        ),
      );
      const result = await validRun();
      expect(result.code).toBe(1);
      expect(result.output).toContain(
        factory("artifacts/demo/mailbox/holds/steer-1.yaml"),
      );
    },
  );
}

function schemaValidationInfra() {
  it.skipIf(process.platform === "win32")(
    "passes a valid infra.yaml the infra turn wrote",
    async () => {
      freshCase(() =>
        write(
          ".factory/artifacts/demo/infra.yaml",
          'gates:\n  - { name: unit, command: "bun test", tier: fast, status: green }\n',
        ),
      );
      const result = await validRun();
      expect(result.code).toBe(0);
      expect(result.output).toContain("9 schema-enforced file(s) valid");
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails on an invalid infra.yaml and names the file",
    async () => {
      freshCase(() =>
        write(
          ".factory/artifacts/demo/infra.yaml",
          'gates:\n  - { name: unit, command: "bun test", tier: medium, status: green }\n',
        ),
      );
      const result = await validRun();
      expect(result.code).toBe(1);
      expect(result.output).toContain(factory("artifacts/demo/infra.yaml"));
    },
  );
}

function schemaValidationPart4() {
  it("fails on an invalid package-local process.yaml and names it", async () => {
    const pkg = makeTmp("schema-pkg-");
    try {
      fs.mkdirSync(path.join(pkg, "config"), { recursive: true });
      fs.writeFileSync(path.join(pkg, "config", "process.yaml"), "flows: 3\n");
      const result = await runSchemaCheck(pkg, {
        FACTORY_REPO_ROOT: pkg,
        FACTORY_TREE_ROOT: undefined,
        FACTORY_RUN_CONFIG: undefined,
      });
      expect(result.code).toBe(1);
      expect(result.output).toContain(path.join(pkg, "config", "process.yaml"));
    } finally {
      removeTreeSync(pkg);
    }
  });

  it("notes absent repo-level files without failing", async () => {
    removeTreeSync(path.join(root, ".factory"));
    const result = await validRun();
    expect(result.code).toBe(0);
    expect(result.output).toContain("not present");
  });
}

function packageWithGeneratedSchemas(): string {
  const pkg = path.join(root, "generated-schemas-package");
  removeTreeSync(pkg);
  fs.mkdirSync(path.join(pkg, "config", "schemas"), { recursive: true });
  writeKernelSchemas(path.join(pkg, "config", "schemas"));
  return pkg;
}

async function runPackageSchemas(pkg: string): Promise<SchemaRun> {
  return runSchemaCheck(pkg, {
    FACTORY_REPO_ROOT: root,
    FACTORY_TREE_ROOT: undefined,
    FACTORY_RUN_CONFIG: undefined,
  });
}

function schemaValidationGeneratedSchemas() {
  it("passes when config/schemas matches what factory schemas generates", async () => {
    freshCase();
    const result = await runPackageSchemas(packageWithGeneratedSchemas());
    expect(result.code).toBe(0);
  });

  it("fails when a committed kernel schema differs from what factory schemas generates", async () => {
    freshCase();
    const pkg = packageWithGeneratedSchemas();
    const schemaPath = path.join(
      pkg,
      "config",
      "schemas",
      "process.schema.json",
    );
    fs.appendFileSync(schemaPath, "\n");
    const result = await runPackageSchemas(pkg);
    expect(result.code).toBe(1);
    expect(result.output).toContain(schemaPath);
  });

  it("fails when a generated kernel schema is missing or unexpected", async () => {
    freshCase();
    const pkg = packageWithGeneratedSchemas();
    const missingPath = path.join(pkg, "config", "schemas", "task.schema.json");
    const strayPath = path.join(pkg, "config", "schemas", "stray.schema.json");
    removeTreeSync(missingPath);
    fs.writeFileSync(strayPath, "{}\n");
    const result = await runPackageSchemas(pkg);
    expect(result.code).toBe(1);
    expect(result.output).toContain(missingPath);
    expect(result.output).toContain(strayPath);
  });
}
