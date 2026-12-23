import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { validateFile } from "../../src/cli/commands.js";
import { runProcess } from "../../src/core/proc.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { encodeFacts, turnFacts } from "../../src/kernel/acceptance/facts.js";
import { steeredConsult } from "../../src/kernel/boundary-steer-consult.js";
import { derive } from "../../src/kernel/derive.js";
import { resolvePlan } from "../../src/kernel/plan-file.js";
import { makeTmp } from "../helpers/tmp.js";
import { STARTED, taskText, writeFile } from "../helpers/validate.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

const UPSCOPE_FINDING =
  "status upscope is not offered to a turn without a task";

describe("steered subarchitect consult self-check", () => {
  it("accepts the consult's own outcome path and judges it from folder facts", async () => {
    const { repo, goal, goalDir } = setupFlowRepo();
    try {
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
        },
        { prompt: "subarchitect" },
        outcomeDir,
        "alpha",
      );
      expect(consult.outcomePath).toBe(path.join(outcomeDir, "i1-alpha.yaml"));
      const selfCheck = (text: string) => {
        fs.writeFileSync(consult.outcomePath, text, "utf8");
        return runProcess({
          cmd: [
            process.execPath,
            path.join(
              consult.folderPath,
              "steps",
              "subarchitect",
              "validate.ts",
            ),
            consult.outcomePath,
          ],
          cwd: runtime.paths.goalCheckout,
        });
      };
      const delivered =
        "status: done\nsummary: consulted\ndecision: continue\n";

      const unedited = await selfCheck(delivered);
      expect(unedited.code).toBe(1);
      expect(unedited.stderr).toContain("is unchanged since the turn started");

      writeFile(goalDir, "epics/alpha.md", "# alpha\n\n- beta: do beta\n");
      const valid = await selfCheck(delivered);
      expect(valid.stderr).toBe("");
      expect(valid.code).toBe(0);

      const rejected = await selfCheck(
        `${delivered.replace("done", "upscope")}debtClosed:\n  - id: nope#1\n    reason: gone\n`,
      );
      expect(rejected.code).toBe(1);
      expect(rejected.stderr).toContain(UPSCOPE_FINDING);
      expect(rejected.stderr).toContain("unknown debt id: nope#1");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});

describe("factory validate on a record's upscope status", () => {
  const upscopeFindings = async (started: string): Promise<string[]> => {
    const root = makeTmp("factory-validate-upscope-");
    try {
      const record = path.join("records", "00042-i1-alpha-implement-r1");
      writeFile(root, path.join(record, "started.yaml"), started);
      const outcome = writeFile(
        root,
        path.join(record, "outcome.yaml"),
        "status: upscope\nsummary: needs a second seam\n",
      );
      return (await validateFile(outcome, { repo: root })).findings;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  it("accepts it from a task step", async () => {
    expect(
      await upscopeFindings(`${STARTED("implement")}slug: alpha\n`),
    ).toEqual([]);
  });

  it("rejects it from a turn without a task", async () => {
    const findings = await upscopeFindings(STARTED("pm"));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain(UPSCOPE_FINDING);
  });
});

describe("a task turn's self-check from folder facts", () => {
  it("keeps upscope and applies the last-call review rule", async () => {
    const { repo, goal, goalDir } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(
        repo,
        goal,
        { fake: new FakeHarness() },
        { prepareIntegrationCheckout: false },
      );
      writeFile(goalDir, "tasks/alpha.md", taskText("alpha", 1, "alpha works"));
      const factsFile = writeFile(
        goalDir,
        "acceptance.json",
        encodeFacts(
          await turnFacts(runtime, {
            step: "review",
            slug: "alpha",
            expectation: "review",
            lastCall: true,
          }),
        ),
      );
      const judge = async (status: string, verdict: string) => {
        const outcome = writeFile(
          goalDir,
          "delivered.yaml",
          `status: ${status}\nsummary: reviewed\nverdict: ${verdict}\n`,
        );
        return (await validateFile(outcome, { acceptance: factsFile }))
          .findings;
      };

      expect(await judge("upscope", "approve")).toEqual([]);
      expect((await judge("done", "changes")).join("\n")).toContain("changes");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
