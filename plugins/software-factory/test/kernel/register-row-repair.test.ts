import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const planWith = (row: string) =>
  [
    "# Milestone 1",
    "",
    "## Architect register",
    "",
    row,
    "",
    "## Milestone 1",
    "",
    "- goal-only — goal-level work.",
  ].join("\n");

const NONE_ROW = "- none — goal-level plan only";
const BROKEN_ROW = "- epic `alpha` | architect `main` | plan `plan.md`";
const FIXED_ROW =
  "- epic `alpha` | architect `main` | plan `plan.md` | scope `src/alpha/**` | opened i1 | active";

function captureWarnings(): {
  warnings: string[];
  restore: () => void;
} {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  return {
    warnings,
    restore: () => {
      console.warn = original;
    },
  };
}

describe("register row repair", () => {
  it("tolerates a `- none — …` row with a warning and proceeds to the PM", async () => {
    const { repo, goal } = setupFlowRepo({
      process: { hierarchy: { depth: 2 } },
    });
    const capture = captureWarnings();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      let archCalls = 0;
      let pmCalls = 0;
      harness.script(
        (req, ctx) => {
          archCalls += 1;
          fs.writeFileSync(
            runtime.store.plans.path,
            planWith(NONE_ROW),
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
          pmCalls += 1;
          ctx.writeOutcome(outcome({ summary: "no tasks" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );

      const result = await runBoundary(runtime, { relaunch: false });
      expect(result.decision).toBe("continue");
      expect(archCalls).toBe(1);
      expect(pmCalls).toBe(1);
      expect(capture.warnings.join("\n")).toMatch(/names no epic/);
      const record = (await runtime.store.listRecords()).find(
        (r) => r.step === "architect",
      );
      expect(record?.repairFindings).toBeUndefined();
    } finally {
      capture.restore();
      cleanupFlowRepo(repo);
    }
  });

  it("draws one repair turn for an epic-naming broken row, then proceeds once fixed", async () => {
    const { repo, goal } = setupFlowRepo({
      process: { hierarchy: { depth: 2 } },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      let archCalls = 0;
      let pmCalls = 0;
      harness.script(
        (req, ctx) => {
          archCalls += 1;
          fs.writeFileSync(
            runtime.store.plans.path,
            planWith(archCalls === 1 ? BROKEN_ROW : FIXED_ROW),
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
          pmCalls += 1;
          ctx.writeOutcome(outcome({ summary: "no tasks" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );

      const result = await runBoundary(runtime, { relaunch: false });
      expect(result.decision).toBe("continue");
      expect(archCalls).toBe(2);
      expect(pmCalls).toBe(1);
      const record = (await runtime.store.listRecords()).find(
        (r) => r.step === "architect",
      );
      expect(record?.repairFindings).toHaveLength(1);
      expect(record?.repairFindings?.[0]).toMatch(/cannot be parsed/);
      expect(record?.repairFindingsResolved).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("blocks only when the repair leaves an epic-naming row unreadable", async () => {
    const { repo, goal } = setupFlowRepo({
      process: { hierarchy: { depth: 2 } },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      let archCalls = 0;
      let pmCalls = 0;
      harness.script(
        (req, ctx) => {
          archCalls += 1;
          fs.writeFileSync(
            runtime.store.plans.path,
            planWith(BROKEN_ROW),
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
          pmCalls += 1;
          ctx.writeOutcome(outcome({ summary: "no tasks" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );

      const result = await runBoundary(runtime, { relaunch: false });
      expect(result.decision).toBe("blocked");
      expect(result.cause).toMatch(/cannot be parsed/);
      expect(archCalls).toBe(2);
      expect(pmCalls).toBe(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
