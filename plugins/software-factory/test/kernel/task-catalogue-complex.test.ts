import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { preflight } from "../../src/kernel/preflight.js";
import { createFolderStore } from "../../src/kernel/store.js";
import {
  cleanup,
  DEFAULT_RUN_YAML,
  type E2EGoal,
  expectLaunch,
  makeGoal,
  recordsOf,
} from "./e2e-helpers.js";
import { whenTurn } from "./helpers.js";
import {
  approve,
  architect,
  pmWrites,
  typedStateOf,
  typedTask,
} from "./task-catalogue-helpers.js";
import { outcome } from "./test-env.js";

const COMPLEX_PROCESS_YAML = [
  "flows:",
  "  complex:",
  "    steps:",
  "      - id: implement",
  "        prompt: implementer",
  "        role: implementer",
  "        alias: implementer",
  "        schema: implement",
  "        alternates: [implementer-b]",
  "        escalation: { afterLaunches: 0, alias: escalation }",
  "        unfinishedPrompt: unfinished-turn",
  "      - id: qa",
  "        prompt: qa",
  "        role: tester",
  "        alias: qa",
  "        qa: true",
  "        changes: { max: 2, to: implement }",
  "        deliverable: verdict",
  "      - id: review",
  "        prompt: reviewer",
  "        role: reviewer",
  "        alias: reviewer",
  "        review: true",
  "        changes: { max: 2, to: implement }",
  "        deliverable: verdict",
  "taskTypes:",
  "  complex:",
  "    flow: complex",
  "    group: delivery",
  "    kind: development",
  "    schema: outcome",
  "    useWhen: complex work on the stronger alias",
  "",
].join("\n");

function runYamlWithEscalation(): string {
  return DEFAULT_RUN_YAML.replace(
    "aliases:\n",
    "aliases:\n  escalation: { harness: fake, model: fake-escalation }\n",
  );
}

function scriptComplexTask(goal: E2EGoal): FakeHarness {
  const harness = new FakeHarness({ id: "fake" });
  harness.script(architect(goal, "continue"));
  harness.script(pmWrites(goal, typedTask("hard", "complex")));
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "hard.txt"), "v1\n", "utf8");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "initial complex fix",
          changeSummary: "add hard.txt",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "implement", slug: "hard" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "needs follow-up fix",
          qa: { verdict: "changes", findings: ["handle edge case"] },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "qa", slug: "hard" }) },
  );
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "hard.txt"), "v2\n", "utf8");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "fixed edge case",
          changeSummary: "handle edge case in hard.txt",
          replies: [{ finding: 1, reply: "handled the edge case in hard.txt" }],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "implement", slug: "hard" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "QA accepts",
          qa: { verdict: "accept", findings: [] },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "qa", slug: "hard" }) },
  );
  harness.script(approve(), {
    when: whenTurn({ step: "review", slug: "hard" }),
  });
  harness.script(architect(goal, "done"));
  return harness;
}

describe("complex task type", () => {
  it("runs on escalation from turn 1 and after QA sends it back", async () => {
    const goal = makeGoal({
      processYaml: COMPLEX_PROCESS_YAML,
      runYaml: runYamlWithEscalation(),
    });
    try {
      const harness = scriptComplexTask(goal);
      await expectLaunch(0, goal.repo, harness, 2);
      expect((await typedStateOf(goal)).tasks.hard!.status).toBe("merged");
      const agent = (await recordsOf(goal)).filter(
        (r) => r.slug === "hard" && r.actor === "agent",
      );
      expect(agent.map((r) => r.step)).toEqual([
        "implement",
        "qa",
        "implement",
        "qa",
        "review",
      ]);
      expect(
        agent.filter((r) => r.step === "implement").map((r) => r.alias),
      ).toEqual(["escalation", "escalation"]);
    } finally {
      cleanup(goal);
    }
  });

  it("warns and falls back to implementer when run config omits escalation", async () => {
    const goal = makeGoal({
      processYaml: COMPLEX_PROCESS_YAML,
      runYaml: DEFAULT_RUN_YAML,
    });
    try {
      const configs = loadConfigs(goal.repo.dir);
      const paths = resolveGoalPaths(configs, goal.repo.dir, "demo");
      const store = createFolderStore(
        paths.goalDir,
        undefined,
        configs.process.taskTypes,
        undefined,
        paths.recordsDir,
      );
      await store.ensureLayout();
      const checked = await preflight({
        configs,
        paths,
        store,
        harnesses: new Map([["fake", new FakeHarness({ id: "fake" })]]),
        baseGates: false,
      });
      expect(checked.findingWarnings).toContainEqual(
        expect.objectContaining({
          key: "aliases.escalation",
          scope: "warning",
        }),
      );
      const harness = new FakeHarness({ id: "fake" });
      harness.script(architect(goal, "continue"));
      harness.script(pmWrites(goal, typedTask("hard", "complex")));
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "hard.txt"), "hard\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "hard implemented",
              changeSummary: "add hard.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement", slug: "hard" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "QA accepts",
              qa: { verdict: "accept", findings: [] },
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "qa", slug: "hard" }) },
      );
      harness.script(approve(), {
        when: whenTurn({ step: "review", slug: "hard" }),
      });
      harness.script(architect(goal, "done"));
      await expectLaunch(0, goal.repo, harness, 2);
      expect((await typedStateOf(goal)).tasks.hard!.status).toBe("merged");
      const implement = (await recordsOf(goal)).find(
        (r) =>
          r.slug === "hard" && r.actor === "agent" && r.step === "implement",
      );
      expect(implement?.alias).toBe("implementer");
    } finally {
      cleanup(goal);
    }
  });
});
