import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { collectSteered } from "../../src/kernel/boundary-steer.js";
import type {
  SteeredConsult,
  SteeredHosting,
} from "../../src/kernel/boundary-types.js";
import type { Outcome } from "../../src/kernel/types.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

/** A hosted consult whose child delivered `delivered` after editing its plan. */
function deliveredConsult(
  goalDir: string,
  epic: string,
  delivered: Outcome,
): SteeredConsult {
  const planPath = path.join(goalDir, "epics", `${epic}.md`);
  const outcomePath = path.join(goalDir, `${epic}-outcome.yaml`);
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  fs.writeFileSync(planPath, "# edited plan\n", "utf8");
  fs.writeFileSync(outcomePath, yaml.stringify(delivered), "utf8");
  return {
    epic,
    plan: {
      scope: { kind: "epic", epic },
      rel: `epics/${epic}.md`,
      path: planPath,
    },
    planBefore: "# plan\n",
    name: `epic-${epic}`,
    outcomePath,
    prompt: "",
    promptBytes: 0,
    folderPath: goalDir,
    shownConcerns: [],
  };
}

describe("steered subarchitect consult delivery", () => {
  it("skips an outcome carrying upscope, which a consult is never asked", async () => {
    const { repo, goal, goalDir } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(
        repo,
        goal,
        { fake: new FakeHarness() },
        { prepareIntegrationCheckout: false },
      );
      const report = { summary: "consulted", decision: "continue" };
      const consults = [
        deliveredConsult(
          goalDir,
          "alpha",
          outcome({ ...report, upscope: "yes" }),
        ),
        deliveredConsult(goalDir, "beta", outcome(report)),
      ];
      const hosting: SteeredHosting = {
        consults,
        agents: [],
        subarchitects: "",
        start: () => {},
        stop: async () => [],
      };

      const { delivered, failure } = await collectSteered(runtime, hosting, {
        iteration: 1,
      });

      expect(failure).toBeUndefined();
      expect([...delivered.keys()]).toEqual(["beta"]);
      const records = await runtime.store.listRecords();
      expect(records.map((record) => record.architect)).toEqual(["beta"]);
      // The skipped file is gone, so the report turn cannot re-read it.
      expect(fs.existsSync(consults[0]!.outcomePath)).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
