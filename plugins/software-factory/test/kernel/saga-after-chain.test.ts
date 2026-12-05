import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { cleanup, expectLaunch, makeGoal, pmScopeOf } from "./e2e-helpers.js";
import { outcome } from "./test-env.js";

// Alphabetical order is app, mid, zeta; the chain makes zeta the foundation.
const CHAIN = ["zeta", "mid", "app"] as const;
const AFTER: Record<string, string> = { mid: "zeta", app: "mid" };

const GOAL_PLAN = `# Milestone 1

## Architect register

${[...CHAIN]
  .reverse()
  .map(
    (epic) =>
      `- epic \`${epic}\` | architect \`subarchitect\` | plan \`epics/${epic}.md\` | scope \`${epic}.txt\` | opened i1 | active${AFTER[epic] ? ` | after \`${AFTER[epic]}\`` : ""}`,
  )
  .join("\n")}
`;

function epicPlan(epic: string): string {
  return `# Epic ${epic}\n\n## Milestone 1\n\n- \`${epic}.build\` — create ${epic}.txt.\n  - done: ${epic}.txt exists.\n`;
}

function epicTask(epic: string): string {
  return [
    "---",
    `slug: ${epic}.build`,
    `title: Create ${epic}.txt`,
    "kind: development",
    "flow: implement-review",
    "deps: []",
    `scope: [${epic}.txt]`,
    `epic: ${epic}`,
    "source: plan",
    "---",
    "",
    `Create ${epic}.txt.`,
    "",
    `Done when: ${epic}.txt exists.`,
    "",
  ].join("\n");
}

function passOf(req: Parameters<FakeTurnHandler>[0]): string {
  return /- pass: `([^`]+)`/.exec(req.prompt)?.[1] ?? "";
}

function epicOf(req: Parameters<FakeTurnHandler>[0]): string {
  return /- epic: `([^`]+)`/.exec(req.prompt)?.[1] ?? "";
}

function inIteration(req: Parameters<FakeTurnHandler>[0], n: number): boolean {
  return fakeTurnIdentity(req).record.includes(`-i${n}-`);
}

function scriptChain(goal: ReturnType<typeof makeGoal>, harness: FakeHarness) {
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(goal.planPath, GOAL_PLAN, "utf8");
      ctx.writeOutcome(outcome({ summary: "split", decision: "continue" }));
      return fakeTurnResult(req);
    },
    {
      when: (req) =>
        inIteration(req, 1) && fakeTurnIdentity(req).step === "architect",
    },
  );
  harness.script(
    (req, ctx) => {
      const plan = path.join(goal.goalDir, `epics/${epicOf(req)}.md`);
      fs.mkdirSync(path.dirname(plan), { recursive: true });
      fs.writeFileSync(plan, epicPlan(epicOf(req)), "utf8");
      ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
      return fakeTurnResult(req);
    },
    {
      fallback: true,
      when: (req) => inIteration(req, 1) && passOf(req) === "direction",
    },
  );
  harness.script(
    (req, ctx) => {
      const epic = pmScopeOf(req) as string;
      if (epic === "goal") {
        ctx.writeOutcome(outcome({ summary: "no goal-level tasks" }));
        return fakeTurnResult(req);
      }
      fs.mkdirSync(goal.tasksDir, { recursive: true });
      fs.writeFileSync(
        path.join(goal.tasksDir, `${epic}.build.md`),
        epicTask(epic),
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: `filed ${epic}.build` }));
      return fakeTurnResult(req);
    },
    {
      fallback: true,
      when: (req) => pmScopeOf(req) !== undefined && inIteration(req, 1),
    },
  );
  harness.script(
    (req, ctx) => {
      const file = `${fakeTurnIdentity(req).slug?.split(".")[0]}.txt`;
      fs.writeFileSync(path.join(req.cwd!, file), "x\n", "utf8");
      ctx.writeOutcome(
        outcome({ summary: "created", changeSummary: `add ${file}` }),
      );
      return fakeTurnResult(req);
    },
    {
      fallback: true,
      when: (req) => fakeTurnIdentity(req).step === "implement",
    },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "ok",
          verdict: "approve",
          changeSummary: "approve",
        }),
      );
      return fakeTurnResult(req);
    },
    { fallback: true, when: (req) => fakeTurnIdentity(req).step === "review" },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "done", decision: "done" }));
      return fakeTurnResult(req);
    },
    { fallback: true, when: (req) => inIteration(req, 2) },
  );
}

describe("saga passes ordered by after", () => {
  it("consults, checks and reports a chain foundation first, then the top", async () => {
    const goal = makeGoal({ processYaml: "hierarchy:\n  depth: 2\n" });
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptChain(goal, harness);
      await expectLaunch(0, goal.repo, harness, 2);

      const directionOrder = harness.calls
        .filter((call) => inIteration(call, 1) && passOf(call) === "direction")
        .map(epicOf);
      expect(directionOrder).toEqual([...CHAIN]);

      const records = await createFolderStore(
        goal.goalDir,
        undefined,
        {},
        undefined,
        goal.recordsDir,
      ).listRecords();
      const trace = records
        .filter(
          (record) =>
            record.iteration === 2 &&
            (record.step === "plancheck" ||
              record.step === "subarchitect" ||
              record.step === "architect"),
        )
        .sort((a, b) => a.seq - b.seq)
        .map((record) =>
          record.step === "architect"
            ? "top"
            : `${record.step}:${record.architect ?? "goal"}`,
        );
      expect(trace).toEqual([
        ...CHAIN.map((epic) => `plancheck:${epic}`),
        "plancheck:goal",
        ...CHAIN.map((epic) => `subarchitect:${epic}`),
        "top",
      ]);
    } finally {
      cleanup(goal);
    }
  }, 120_000);
});
