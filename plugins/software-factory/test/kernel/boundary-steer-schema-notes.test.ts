import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { z } from "zod";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { collectSteered } from "../../src/kernel/boundary-steer.js";
import { steeredConsult } from "../../src/kernel/boundary-steer-consult.js";
import type { SteeredHosting } from "../../src/kernel/boundary-types.js";
import { derive } from "../../src/kernel/derive.js";
import { OUTCOME_SCHEMAS } from "../../src/kernel/outcome-schemas.js";
import { resolvePlan } from "../../src/kernel/plan-file.js";
import type { Outcome } from "../../src/kernel/types.js";
import { writeFile } from "../helpers/validate.js";
import { makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("steered subarchitect consult schema notes", () => {
  const cases: {
    name: string;
    outcomeSchema: z.ZodType<Outcome>;
    advisory: RegExp;
  }[] = [
    {
      name: "refused example",
      outcomeSchema: OUTCOME_SCHEMAS.architect.extend({
        summary: z
          .string()
          .regex(/^THE REQUESTED WORK IS COMPLETE AND THE GATES PASS$/i),
      }) as z.ZodType<Outcome>,
      advisory: /rejected its own example: \$\.summary:/,
    },
    {
      name: "evaluator fault",
      outcomeSchema: OUTCOME_SCHEMAS.architect.meta({
        unevaluatedProperties: false,
      }) as z.ZodType<Outcome>,
      advisory:
        /example evaluation failed: \$: evaluator failed: unevaluatedProperties/,
    },
  ];

  for (const row of cases) {
    it(`records a ${row.name} as an advisory on the steered turn's record`, async () => {
      const { repo, goal, goalDir } = setupFlowRepo();
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness(),
      });
      writeFile(goalDir, "plan.md", "# Plan\n");
      writeFile(goalDir, "epics/alpha.md", "# alpha\n");
      const outcomeDir = path.join(runtime.paths.sessionsDir, "subarchitect");
      fs.mkdirSync(outcomeDir, { recursive: true });
      const consult = await steeredConsult(
        runtime,
        {
          iteration: 1,
          turn: "boundary",
          goalPlanFile: resolvePlan(goalDir, { kind: "goal" }),
          planText: "# Plan\n",
          tasks: [],
          state: derive([], [], runtime.configs.process.flows),
          records: [],
          steers: new Map(),
          outcomeSchema: row.outcomeSchema,
        },
        { prompt: "subarchitect" },
        outcomeDir,
        "alpha",
      );
      expect(consult.schemaNotes).toHaveLength(1);
      expect(consult.schemaNotes[0]).toMatch(row.advisory);
      fs.writeFileSync(
        consult.outcomePath,
        yaml.stringify(outcome({ summary: "consulted", decision: "continue" })),
        "utf8",
      );
      writeFile(goalDir, "epics/alpha.md", "# alpha\n\n- beta: do beta\n");
      const hosting: SteeredHosting = {
        consults: [consult],
        agents: [],
        subarchitects: "",
        start: () => {},
        stop: async () => [],
      };
      const { delivered, failure } = await collectSteered(runtime, hosting, {
        iteration: 1,
      });
      expect(failure).toBeUndefined();
      expect([...delivered.keys()]).toEqual(["alpha"]);
      const records = await runtime.store.listRecords();
      const record = records.find(
        (entry) => entry.step === "subarchitect" && entry.architect === "alpha",
      );
      expect(record?.advisories).toContain(consult.schemaNotes[0]!);
    });
  }
});
