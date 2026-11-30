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
  outcome,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";

const INTENT = "# Goal\n\n- [[KernelCore]] The kernel works.\n";

const STATUS = "- KernelCore — satisfied: src/kernel\n";

const GOAL_PLAN = `# Milestone 1

## Architect register

- epic \`alpha\` | architect \`subarchitect\` | plan \`epics/alpha.md\` | scope \`alpha.txt\` | opened i1 | active

## Milestone 1

- goal-only — goal-level work.
`;

describe("architect and subarchitect turn validate callbacks", () => {
  it("repairs an architect turn that wrote no delivery status", async () => {
    const { repo, goal, goalDir } = setupFlowRepo();
    try {
      fs.writeFileSync(path.join(goalDir, "intent.md"), INTENT, "utf8");
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      let archCalls = 0;
      harness.script(
        (req, ctx) => {
          archCalls += 1;
          fs.writeFileSync(
            runtime.store.plans.path,
            "# Milestone 1\n\n## t1\nPlan.\n",
            "utf8",
          );
          if (archCalls === 2) {
            fs.writeFileSync(
              path.join(goalDir, "delivery-status.md"),
              STATUS,
              "utf8",
            );
          }
          ctx.writeOutcome(
            outcome({ summary: "planned", decision: "continue" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "no tasks" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );

      await runBoundary(runtime, { relaunch: false });
      expect(archCalls).toBe(2);
      const record = (await runtime.store.listRecords()).find(
        (r) => r.step === "architect",
      );
      expect(record?.repairFindings).toHaveLength(1);
      expect(record?.repairFindings?.[0]).toContain(
        "delivery-status.md is missing",
      );
      expect(record?.repairFindingsResolved).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("moves saga rows to the epic file and checks the epic's own plan", async () => {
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
      let archCalls = 0;
      let subCalls = 0;
      harness.script(
        (req, ctx) => {
          archCalls += 1;
          fs.writeFileSync(runtime.store.plans.path, GOAL_PLAN, "utf8");
          fs.writeFileSync(
            path.join(goalDir, "delivery-status.md"),
            archCalls === 1
              ? "- KernelCore — satisfied: src/kernel\n"
              : "- KernelCore — in alpha: planned\n",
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
          const epicPlan = path.join(goalDir, "epics/alpha.md");
          fs.mkdirSync(path.dirname(epicPlan), { recursive: true });
          fs.writeFileSync(
            epicPlan,
            "# Epic alpha\n\n## Milestone 1\n\n- a1 — epic work.\n",
            "utf8",
          );
          fs.writeFileSync(
            epicStatus,
            subCalls === 1
              ? "- KernelCore — planned: `goal-only`\n"
              : "- KernelCore — satisfied: src/alpha\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({ summary: "epic planned", decision: "continue" }),
          );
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

      const boundary = await runBoundary(runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(archCalls).toBe(2);
      expect(subCalls).toBe(2);
      const records = await runtime.store.listRecords();
      const archRecord = records.find((r) => r.step === "architect");
      const epicRecord = records.find((r) => r.step === "subarchitect");
      expect(archRecord?.repairFindings).toHaveLength(1);
      const archFinding = archRecord?.repairFindings?.[0] ?? "";
      expect(archFinding).toMatch(/mov/i);
      expect(archFinding).toContain("KernelCore");
      expect(epicRecord?.repairFindings).toHaveLength(1);
      const epicFinding = epicRecord?.repairFindings?.[0] ?? "";
      expect(epicFinding).toContain("epics/alpha/delivery-status.md");
      expect(epicFinding).toContain("epics/alpha.md");
      expect(archRecord?.repairFindingsResolved).toBe(true);
      expect(epicRecord?.repairFindingsResolved).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("repairs an architect outcome whose delivery status names an unknown slug", async () => {
    const { repo, goal, goalDir } = setupFlowRepo();
    try {
      fs.writeFileSync(path.join(goalDir, "intent.md"), INTENT, "utf8");
      fs.writeFileSync(
        path.join(goalDir, "delivery-status.md"),
        STATUS,
        "utf8",
      );
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      let archCalls = 0;
      const prompts: string[] = [];

      harness.script(
        (req, ctx) => {
          archCalls += 1;
          prompts.push(req.prompt);
          if (archCalls === 1) {
            fs.writeFileSync(
              runtime.store.plans.path,
              "# Milestone 1\n\n## t1\nPlan.\n",
              "utf8",
            );
            fs.writeFileSync(
              path.join(goalDir, "delivery-status.md"),
              `- Nope — satisfied: src/nope\n${STATUS}`,
              "utf8",
            );
            ctx.writeOutcome(
              outcome({ summary: "bad slug", decision: "continue" }),
            );
          } else {
            fs.writeFileSync(
              path.join(goalDir, "delivery-status.md"),
              STATUS,
              "utf8",
            );
            ctx.writeOutcome(
              outcome({ summary: "valid slug", decision: "continue" }),
            );
          }
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }), fallback: true },
      );

      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "no tasks" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );

      const boundary = await runBoundary(runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(archCalls).toBe(2);
      expect(prompts[1]).toContain(
        'delivery-status.md:1: unknown intent slug "Nope"',
      );
      const record = (await runtime.store.listRecords()).find(
        (r) => r.step === "architect",
      );
      expect(record?.repairFindings).toEqual([
        'delivery-status.md:1: unknown intent slug "Nope"',
      ]);
      expect(record?.repairFindingsResolved).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("repairs a subarchitect outcome whose delivery status names an unknown slug", async () => {
    const { repo, goal, goalDir } = setupFlowRepo({
      process: { hierarchy: { depth: 2 } },
    });
    try {
      fs.writeFileSync(path.join(goalDir, "intent.md"), INTENT, "utf8");
      fs.writeFileSync(
        path.join(goalDir, "delivery-status.md"),
        STATUS,
        "utf8",
      );
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      let subCalls = 0;
      const subPrompts: string[] = [];

      harness.script(
        (req, ctx) => {
          fs.writeFileSync(runtime.store.plans.path, GOAL_PLAN, "utf8");
          ctx.writeOutcome(
            outcome({
              summary: "registered alpha",
              decision: "continue",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          subCalls += 1;
          subPrompts.push(req.prompt);
          const epicPlan = path.join(runtime.store.goalDir, "epics/alpha.md");
          if (subCalls === 1) {
            fs.mkdirSync(path.dirname(epicPlan), { recursive: true });
            fs.writeFileSync(
              epicPlan,
              "# Epic alpha\n\n## a1\nPlan.\n",
              "utf8",
            );
            fs.writeFileSync(
              path.join(goalDir, "delivery-status.md"),
              `- MissingEpicSlug — satisfied: src/missing\n${STATUS}`,
              "utf8",
            );
            ctx.writeOutcome(
              outcome({
                summary: "bad subarchitect slug",
                decision: "continue",
              }),
            );
          } else {
            fs.writeFileSync(
              path.join(goalDir, "delivery-status.md"),
              STATUS,
              "utf8",
            );
            ctx.writeOutcome(
              outcome({
                summary: "valid subarchitect slug",
                decision: "continue",
              }),
            );
          }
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

      const boundary = await runBoundary(runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(subCalls).toBe(2);
      expect(subPrompts[1]).toContain(
        'delivery-status.md:1: unknown intent slug "MissingEpicSlug"',
      );
      const record = (await runtime.store.listRecords()).find(
        (r) => r.step === "subarchitect",
      );
      expect(record?.repairFindings).toEqual([
        'delivery-status.md:1: unknown intent slug "MissingEpicSlug"',
      ]);
      expect(record?.repairFindingsResolved).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
