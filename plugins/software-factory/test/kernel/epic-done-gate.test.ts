import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const INTENT = "# Goal\n\n- [[KernelCore]] The kernel works.\n";

const GOAL_PLAN = `# Milestone 1

## Architect register

- epic \`alpha\` | architect \`subarchitect\` | plan \`epics/alpha.md\` | scope \`alpha.txt\` | opened i1 | active

## Milestone 1

- goal-only — goal-level work.
`;

describe("epic consult done gate", () => {
  it("rejects an epic's done while its rows are planned or its plan awaits, then accepts it clean", async () => {
    const { repo, goal, goalDir } = setupFlowRepo({
      process: { hierarchy: { depth: 2 } },
    });
    try {
      fs.writeFileSync(path.join(goalDir, "intent.md"), INTENT, "utf8");
      const epicStatus = path.join(goalDir, "epics/alpha/delivery-status.md");
      fs.mkdirSync(path.dirname(epicStatus), { recursive: true });
      fs.writeFileSync(epicStatus, "- KernelCore — planned: `a1`\n", "utf8");
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      let subCalls = 0;
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(runtime.store.plans.path, GOAL_PLAN, "utf8");
          fs.writeFileSync(
            path.join(goalDir, "delivery-status.md"),
            "- KernelCore — in alpha: planned\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({ summary: "planned", decision: "continue" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          subCalls += 1;
          fs.writeFileSync(
            path.join(goalDir, "epics/alpha.md"),
            "# Epic alpha\n\n## Milestone 1\n\n- a1 — epic work.\n" +
              (subCalls === 1 ? "\n- awaits: spike-x\n" : ""),
            "utf8",
          );
          fs.writeFileSync(
            epicStatus,
            subCalls === 1
              ? "- KernelCore — planned: `a1`\n"
              : "- KernelCore — satisfied: src/alpha\n",
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: "epic", decision: "done" }));
          return fakeTurnResult(req);
        },
        {
          when: (req) => fakeTurnIdentity(req).step === "subarchitect",
          fallback: true,
        },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "no tasks" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );

      await runBoundary(runtime, { relaunch: false });
      expect(subCalls).toBe(2);
      const records = await runtime.store.listRecords();
      const epicRecord = records.find((r) => r.step === "subarchitect");
      const findings = epicRecord?.repairFindings ?? [];
      expect(findings).toHaveLength(2);
      expect(findings.join("\n")).toContain(
        'epics/alpha/delivery-status.md:1: decision done while "KernelCore" is planned',
      );
      expect(findings.join("\n")).toContain(
        "decision done while a milestone still awaits: - awaits: spike-x",
      );
      expect(epicRecord?.repairFindingsResolved).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
