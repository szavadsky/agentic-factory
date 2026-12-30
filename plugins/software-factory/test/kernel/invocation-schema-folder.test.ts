import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { parse as parseYaml } from "yaml";
import { removeFileSync, removeTreeSync } from "../../src/core/fs-retry.js";
import { runProcess } from "../../src/core/proc.js";
import { deliverableTargetsFor } from "../../src/kernel/agent/launch-folder-validation.js";
import { defaultFieldDescriptions } from "../../src/kernel/field-descriptions.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import { setupAgentRuntime } from "./agent-runtime-fixtures.js";
import {
  containsRefOrDefs,
  props,
  type SchemaObj,
} from "./invocation-schema-helpers.js";
import { large, launchSession } from "./launch-folder-helpers.js";

const TASK = (slug: string) =>
  `---\nslug: ${slug}\ntitle: A task\ntype: development\ndeps: []\nrevision: 1\n---\n\nBody.\n`;

/** One goal-level step: its deliverables, then the change that breaks one. */
const STEPS = [
  {
    step: "front",
    targets: { class_path: "class.yaml", tasks_dir: "tasks" },
    schemas: ["outcome", "class", "task"],
    files: {
      "class.yaml": "class: trivial\nslug: first-task\n",
      "tasks/first-task.md": TASK("first-task"),
    },
    broken: ["class.yaml", null],
    stderr: "missing required deliverable",
  },
  {
    step: "pm",
    targets: { tasks_dir: "tasks", holds_dir: "holds" },
    schemas: ["outcome", "task", "hold"],
    files: {
      "tasks/alpha.md": TASK("alpha"),
      "holds/h1.yaml": "slugs: [alpha]\ngoal: false\n",
    },
    broken: ["holds/h1.yaml", "slugs: not-an-array\n"],
    stderr: "slugs",
  },
] as const;

describe("launch folder invocation schemas and deliverable validation", () => {
  for (const row of STEPS) {
    it(`writes ${row.step} deliverable schemas and checks the outcome and deliverables when run without args`, async () => {
      const { root, runtime } = await setupAgentRuntime(
        `factory-${row.step}-schema-`,
      );
      const inGoal = (rel: string) => path.join(runtime.paths.goalDir, rel);
      for (const dir of Object.values(row.targets))
        if (!dir.includes(".")) fs.mkdirSync(inGoal(dir), { recursive: true });
      const session = launchSession(runtime, {
        step: row.step,
        deliverableTargets: deliverableTargetsFor(
          row.step,
          row.step,
          Object.fromEntries(
            Object.entries(row.targets).map(([name, rel]) => [
              name,
              inGoal(rel),
            ]),
          ),
        ),
      });
      session.render(`${row.step} prompt`, {});
      for (const name of row.schemas) {
        const parsed = parseYaml(
          fs.readFileSync(
            path.join(session.schemasDir, `${name}.schema.yaml`),
            "utf8",
          ),
        ) as SchemaObj;
        expect(containsRefOrDefs(parsed)).toBe(false);
        expect(Array.isArray(parsed.examples)).toBe(true);
        const validateExample = new Ajv2020({
          strict: true,
          validateFormats: false,
        }).compile(parsed);
        for (const example of parsed.examples as unknown[]) {
          expect(validateExample(example)).toBe(true);
        }
      }
      fs.mkdirSync(path.dirname(session.outcomePath), { recursive: true });
      fs.writeFileSync(session.outcomePath, "status: done\nsummary: ok\n");
      for (const [rel, text] of Object.entries(row.files))
        fs.writeFileSync(inGoal(rel), text);
      const validate = () =>
        runProcess({
          cmd: [process.execPath, session.validationScriptPath],
          cwd: root,
        });
      const ok = await validate();
      expect(ok.code, ok.stderr + ok.stdout).toBe(0);
      const [file, text] = row.broken;
      if (text === null) removeFileSync(inGoal(file));
      else fs.writeFileSync(inGoal(file), text);
      const broken = await validate();
      expect(broken.code).not.toBe(0);
      expect(broken.stderr).toContain(row.stderr);
    });
  }

  it("reflects field-file overlays from a repo prompt layer in emitted schema YAML and restores deleted schemas mid-session", async () => {
    const { root, runtime } = await setupAgentRuntime(
      "factory-schema-overlay-",
    );
    const fieldFile = path.join(
      root,
      ".factory/prompts/include/fields/outcome/summary.md",
    );
    fs.mkdirSync(path.dirname(fieldFile), { recursive: true });
    fs.writeFileSync(fieldFile, "REPO OVERLAY SUMMARY DESCRIPTION\n");
    const session = launchSession(runtime, {
      library: loadPrompts(runtime.configs.process, root, {}),
    });
    session.render(large("BODY"), { findings: large("BODY") });
    const parsed = parseYaml(
      fs.readFileSync(session.outcomeSchemaPath, "utf8"),
    ) as SchemaObj;
    expect(props(parsed).summary?.description).toContain(
      "REPO OVERLAY SUMMARY DESCRIPTION",
    );
    removeTreeSync(session.schemasDir);
    session.render(large("BODY2"), { findings: large("BODY2") });
    expect(fs.existsSync(session.outcomeSchemaPath)).toBe(true);
  });

  it.each([
    ["fails to render", "Broken {{ nope }}\n"],
    ["renders empty", " \n\t\n"],
  ])(
    "falls back to the shipped summary description when a repo field overlay %s",
    async (_label, overlay) => {
      const { root, runtime } = await setupAgentRuntime(
        "factory-schema-overlay-fallback-",
      );
      const fieldFile = path.join(
        root,
        ".factory/prompts/include/fields/outcome/summary.md",
      );
      fs.mkdirSync(path.dirname(fieldFile), { recursive: true });
      fs.writeFileSync(fieldFile, overlay);
      const session = launchSession(runtime, {
        library: loadPrompts(runtime.configs.process, root, {}),
      });
      session.render(large("BODY"), { findings: large("BODY") });
      const parsed = parseYaml(
        fs.readFileSync(session.outcomeSchemaPath, "utf8"),
      ) as SchemaObj;
      expect(props(parsed).summary?.description).toBe(
        defaultFieldDescriptions().render("outcome", "summary")?.trim(),
      );
    },
  );
});
