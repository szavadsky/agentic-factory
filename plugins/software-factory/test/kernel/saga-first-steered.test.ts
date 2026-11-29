/**
 * An epic's first consult can be a steered omp child. The register is present
 * without any subarchitect record (a first turn that wrote the plan and then
 * died, or a relaunch on a planned goal), so the child opens the epic plan.
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { LiveAgents } from "../../src/harness/types.js";
import { createFolderStore } from "../../src/kernel/store.js";
import {
  cleanup,
  expectLaunch,
  makeGoal,
  outcome,
  pmScopeOf,
} from "./e2e-helpers.js";
import {
  ALPHA_PLAN,
  iterationOf as recordOf,
  packOf,
  SAGA_PROCESS as PROCESS,
  steeredOutcome,
} from "./saga-helpers.js";

/** A register written before any subarchitect consult: alpha has no history. */
const FIRST_GOAL_PLAN = `# Milestone 1

## Architect register

- epic \`alpha\` | architect \`subarchitect\` | plan \`epics/alpha.md\` | scope \`alpha.txt\` | opened i1 | active
`;

/** The child's outcome as the steer writes it: a file the script collects. */
const ALPHA_OUTCOME = {
  status: "done",
  summary: "alpha opened live",
  concerns: [],
  forward: [],
  decision: "continue",
};

describe("saga first consult", () => {
  it("steers an epic's first consult without an earlier subarchitect record", async () => {
    const goal = makeGoal({ processYaml: PROCESS });
    try {
      fs.writeFileSync(goal.planPath, FIRST_GOAL_PLAN, "utf8");
      const alphaPlan = path.join(goal.goalDir, "epics/alpha.md");
      const childFile = path.join(goal.goalDir, "sessions", "epic-alpha.jsonl");
      const steers: Array<{ id: string; message: string }> = [];
      const agents: LiveAgents = {
        list: async () => [
          {
            id: "epic-alpha",
            agent: "subarchitect",
            status: "running",
            sessionFile: childFile,
          },
        ],
        steer: async (id, message) => {
          steers.push({ id, message });
          expect(message).toContain("- turn: `first`");
          expect(message).toContain("- pass: `direction`");
          expect(message).toContain("- epic: `alpha`");
          expect(fs.readFileSync(packOf(message), "utf8")).toContain(
            "epics/alpha.md",
          );
          fs.mkdirSync(path.dirname(alphaPlan), { recursive: true });
          fs.writeFileSync(
            alphaPlan,
            `${ALPHA_PLAN}\n## Milestone 2\n- the first consult opened the plan.\n`,
            "utf8",
          );
          const outcomePath = steeredOutcome(message);
          fs.mkdirSync(path.dirname(outcomePath), { recursive: true });
          fs.writeFileSync(outcomePath, JSON.stringify(ALPHA_OUTCOME), "utf8");
        },
      };
      const harness = new FakeHarness({
        id: "fake",
        caps: { subagents: "steer" },
        live: () => agents,
      });
      harness.script(
        (req, ctx) => {
          expect(req.prompt).not.toContain("## Subarchitects in this session");
          expect(req.onLive).toBeUndefined();
          expect(steers).toEqual([]);
          fs.appendFileSync(
            goal.planPath,
            "\n## Milestone 2\n- hold.\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({ summary: "alpha opens", decision: "continue" }),
          );
          return fakeTurnResult(req);
        },
        { when: (req) => recordOf(req).includes("-i1-architect-") },
      );
      harness.script(
        (req, ctx) => {
          expect(req.prompt).toContain("- epic `alpha`");
          expect(req.prompt).toContain("## Subarchitects in this session");
          ctx.writeOutcome(outcome({ summary: "hosted" }));
          return fakeTurnResult(req);
        },
        { when: (req) => recordOf(req).includes("-i1-subarchitecthost-") },
      );
      for (const scope of ["alpha", "goal"]) {
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(outcome({ summary: `no new tasks for ${scope}` }));
            return fakeTurnResult(req);
          },
          { when: (req) => pmScopeOf(req) === scope },
        );
      }

      await expectLaunch(3, goal.repo, harness, 1);

      expect(steers.map((steer) => steer.id)).toEqual(["epic-alpha"]);
      // The child's consult is alpha's only turn: no written subarchitect turn
      // ran in the direction pass it would have needed before.
      expect(
        harness.calls.filter((call) =>
          recordOf(call).includes("-i1-subarchitect-"),
        ),
      ).toEqual([]);
      expect(fs.readFileSync(alphaPlan, "utf8")).toContain(
        "the first consult opened the plan",
      );
      expect(
        harness.calls.some(
          (call) =>
            recordOf(call).includes("-i1-planreview-") &&
            call.prompt.includes("epics/alpha.md"),
        ),
      ).toBe(true);
      const store = createFolderStore(
        goal.goalDir,
        undefined,
        {},
        undefined,
        goal.recordsDir,
      );
      const consults = (await store.listRecords()).filter(
        (record) =>
          record.step === "subarchitect" && record.architect === "alpha",
      );
      expect(consults.map((record) => record.outcome?.summary)).toEqual([
        "alpha opened live",
      ]);
      expect(consults[0]?.session?.id).toBe(childFile);
      expect(consults[0]?.session?.compacted).toBe(true);
      expect(
        fs.readFileSync(
          path.join(goal.goalDir, "iterations/1/epics/alpha/summary.md"),
          "utf8",
        ),
      ).toContain("alpha opened live");
    } finally {
      cleanup(goal);
    }
  }, 30_000);
});
