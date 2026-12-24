import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { runProcess } from "../../src/core/proc.js";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { acceptDelivery } from "../../src/kernel/acceptance/delivery.js";
import { ACCEPTANCE_FILE } from "../../src/kernel/acceptance/facts.js";
import {
  launchFolderPath,
  launchIdentityFor,
} from "../../src/kernel/agent/launch-folder.js";
import { deliverableTargetsFor } from "../../src/kernel/agent/launch-folder-validation.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { defaultFieldDescriptions } from "../../src/kernel/field-descriptions.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { OUTCOME_SCHEMAS } from "../../src/kernel/outcome-schemas.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import type { Outcome } from "../../src/kernel/types.js";
import { setupAgentRuntime } from "./agent-runtime-fixtures.js";
import {
  containsRefOrDefs,
  props,
  type SchemaObj,
} from "./invocation-schema-helpers.js";
import { large, launchSession } from "./launch-folder-helpers.js";

const TASK = (slug: string) =>
  `---\nslug: ${slug}\ntitle: A task\ntype: development\ndeps: []\nrevision: 1\n---\n\nBody.\n`;

const ARCHITECT_VARS = {
  turn: "boundary",
  iteration: "1",
  intent_path: "/g/intent.md",
  plan_path: "/g/plan.md",
  checkout: "/wt",
  pack_path: "/g/pack.md",
  digest_path: "",
  steers_index: "none",
};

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
      if (text === null) fs.rmSync(inGoal(file));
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
    fs.rmSync(session.schemasDir, { recursive: true, force: true });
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

  it("records a refused example or an evaluator fault as a turn advisory and lets the turn and its acceptance continue", async () => {
    const cases = [
      {
        name: "refused-example",
        outcomeSchema: OUTCOME_SCHEMAS.architect.extend({
          note: z
            .string()
            .regex(/^EXAMPLE NOTE$/i)
            .optional(),
        }),
        extraOutcomeFields: ["note"],
        advisory: /rejected its own example: \$\.note:/,
        acceptanceAdvisory: undefined,
      },
      {
        name: "evaluator-fault",
        outcomeSchema: OUTCOME_SCHEMAS.architect.meta({
          unevaluatedProperties: false,
        }),
        extraOutcomeFields: [],
        advisory:
          /example evaluation failed: \$: evaluator failed: unevaluatedProperties/,
        acceptanceAdvisory:
          /invocation schema: \$: evaluator failed: unevaluatedProperties/,
      },
    ];
    for (const row of cases) {
      const { root, fake, runtime } = await setupAgentRuntime(
        `factory-schema-${row.name}-`,
      );
      let deliveredPath = "";
      fake.script(
        (req, ctx) => {
          deliveredPath = req.outcomePath ?? "";
          ctx.writeOutcome({
            status: "done",
            summary: "planned",
            decision: "done",
            concerns: [],
          });
          return fakeTurnResult(req);
        },
        { fallback: true },
      );
      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "architect", "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: {
          ...ARCHITECT_VARS,
          plan_path: path.join(runtime.paths.goalDir, "plan.md"),
          checkout: root,
        },
        expectation: "architect",
        outcomeSchema: row.outcomeSchema as z.ZodType<Outcome>,
        extraOutcomeFields: row.extraOutcomeFields,
        repairTurns: 0,
      });
      expect(result.record.repairFindings).toBeUndefined();
      expect(result.outcome?.status).toBe("done");
      expect(fake.calls).toHaveLength(1);
      expect(
        result.record.advisories?.some((line) => row.advisory.test(line)),
        `${row.name}: ${result.record.advisories?.join("; ")}`,
      ).toBe(true);

      const factsFile = path.join(
        launchFolderPath(
          runtime.paths,
          launchIdentityFor(runtime, { step: "architect" }),
        ),
        "steps",
        "architect",
        ACCEPTANCE_FILE,
      );
      const accepted = await acceptDelivery(
        factsFile,
        fs.readFileSync(deliveredPath, "utf8"),
      );
      expect(accepted.findings, row.name).toEqual([]);
      if (row.acceptanceAdvisory !== undefined) {
        expect(
          accepted.advisories.some((line) => row.acceptanceAdvisory.test(line)),
          `${row.name}: ${accepted.advisories.join("; ")}`,
        ).toBe(true);
      } else {
        expect(
          accepted.advisories.some((line) => line.includes("evaluator failed")),
          `${row.name}: ${accepted.advisories.join("; ")}`,
        ).toBe(false);
      }
      const checked = await runProcess({
        cmd: [
          process.execPath,
          path.join(path.dirname(factsFile), "validate.ts"),
          deliveredPath,
        ],
        cwd: root,
      });
      expect(checked.code, checked.stderr + checked.stdout).toBe(0);
      if (row.acceptanceAdvisory !== undefined) {
        expect(`${checked.stdout}${checked.stderr}`).toContain(
          "invocation schema: $: evaluator failed: unevaluatedProperties",
        );
      }
    }
  });
});
