import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { countOutcomeRepairs } from "../../src/harness/usage.js";
import { OUTCOME_SETTLE_MS, runAgentTurn } from "../../src/kernel/agent.js";
import {
  PACK_SECTIONS,
  renderContextPack,
} from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { boundaryTarget, resolveTurn } from "../../src/kernel/flow-context.js";
import { makeTmp } from "../helpers/tmp.js";
import { FOLD_VALIDITY_ASK } from "../../src/kernel/pm/concern-fold.js";
import { runtimeFor, setupAgentRuntime } from "./agent-runtime-fixtures.js";
import { task } from "./helpers.js";
import { cleanup, mapPathOf } from "./turn-map-helpers.js";

const vars = {
  turn: "boundary",
  iteration: "1",
  intent_path: "/g/intent.md",
  plan_path: "/g/plan.md",
  checkout: "/wt",
  pack_path: "/g/pack.md",
  digest_path: "",
  steers_index: "none",
};

const pmVars = {
  iteration: "1",
  pm_mode: "derive",
  epic: "",
  epic_scoped: "false",
  epics_attributable: "false",
  intent_path: "/g/intent.md",
  plans: "- goal: /g/plan.md",
  plan_diff: "none",
  tasks_dir: "/g/tasks",
  existing_tasks: "none",
  repair: "",
  steers: "none",
  concerns: "none",
  holds_dir: "/g/mailbox/holds",
  stalls: "none",
  plan_checks: "none",
  pack_path: "/g/iterations/1/context-pack.md",
  pm_edit_rules: "",
  fold_validity_ask: FOLD_VALIDITY_ASK,
};

const implementerVars = {
  task_path: "/g/tasks/a.md",
  report_path: "",
  front_pack: "",
  worktree: "/wt/a",
  resume_note: "",
  setup_command: "none",
  gate_commands: "none",
  base_gates: "not recorded",
  findings: "",
};

function packFixture(): string {
  const tasks = [task("a"), task("b", { deps: ["a"] })];
  return renderContextPack({
    goal: "demo",
    iteration: 1,
    intentPath: "/g/intent.md",
    planPath: "/g/plan.md",
    checkout: "/wt",
    integrationBranch: "factory/demo",
    headHash: "abcdef1234567890",
    tasksDir: "/g/tasks",
    tasks,
    state: derive(tasks, []),
    steers: [],
    setup: [],
    gates: [
      { id: "test", command: "bun test", source: "configured", tier: "fast" },
    ],
    forwarded: [],
    debts: [],
    fullSections: PACK_SECTIONS,
  });
}

function agentTurnPromptSizePart2() {
  it("records pack bytes on architect and PM records", async () => {
    const root = makeTmp("factory-agent-");
    const fake = new FakeHarness({ id: "fake" });
    const runtime = runtimeFor(fake, root);
    await runtime.store.ensureLayout();
    const pack = packFixture();
    await runtime.store.writeFile("iterations/1/context-pack.md", pack);

    let architectPromptBytes = 0;
    let architectMapBytes = 0;
    fake.script((req, ctx) => {
      architectPromptBytes = Buffer.byteLength(req.prompt, "utf8");
      architectMapBytes = Buffer.byteLength(
        fs.readFileSync(mapPathOf(req.prompt), "utf8"),
        "utf8",
      );
      ctx.writeOutcome({
        status: "done",
        summary: "plan",
        decision: "done",
      });
      return fakeTurnResult(req);
    });
    const architect = await runAgentTurn(runtime, {
      target: boundaryTarget(runtime, "architect"),
      cwd: root,
      meta: { iteration: 1, step: "architect", round: 1 },
      vars,
      expectation: "architect",
    });
    expect(architect.record.promptBytes).toBe(architectPromptBytes);
    expect(architect.record.packBytes).toBe(architectMapBytes);
    expect(architect.record.iterationPackBytes).toBe(
      Buffer.byteLength(pack, "utf8"),
    );

    let pmPromptBytes = 0;
    let pmMapBytes = 0;
    fake.script((req, ctx) => {
      pmPromptBytes = Buffer.byteLength(req.prompt, "utf8");
      pmMapBytes = Buffer.byteLength(
        fs.readFileSync(mapPathOf(req.prompt), "utf8"),
        "utf8",
      );
      ctx.writeOutcome({ status: "done", summary: "tasks" });
      return fakeTurnResult(req);
    });
    const pm = await runAgentTurn(runtime, {
      target: boundaryTarget(runtime, "pm"),
      cwd: root,
      meta: { iteration: 1, step: "pm", round: 1 },
      vars: pmVars,
      expectation: "any",
    });
    expect(pm.record.promptBytes).toBe(pmPromptBytes);
    expect(pm.record.packBytes).toBe(pmMapBytes);
    expect(pm.record.iterationPackBytes).toBe(Buffer.byteLength(pack, "utf8"));
    await cleanup(root);
  });
}

function registerBoundedRepairsPart1(): void {
  it("defaults to one reminder from process config", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-repair-");
    try {
      expect(runtime.configs.process.reminders).toBe(1);
      fake.script((req) => fakeTurnResult(req, { text: "nothing" }));
      fake.script((req) => fakeTurnResult(req, { text: "still nothing" }));

      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });

      expect(fake.calls).toHaveLength(2);
      expect(result.outcome?.status).toBe("failed");
      expect(countOutcomeRepairs(result.record.attempts)).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerBoundedRepairsPart2(): void {
  it("delivers when the second repair fixes the outcome", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-repair-");
    try {
      fake.script((req) => fakeTurnResult(req, { text: "nothing" }));
      fake.script((req) => fakeTurnResult(req, { text: "still nothing" }));
      fake.script((req, ctx) => {
        ctx.writeOutcome({ status: "done", summary: "recovered on repair 2" });
        return fakeTurnResult(req);
      });

      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
        repairTurns: 2,
      });

      expect(fake.calls).toHaveLength(3);
      expect(result.outcome?.status).toBe("done");
      expect(result.outcome?.summary).toBe("recovered on repair 2");
      expect(result.record.attempts).toHaveLength(3);
      expect(countOutcomeRepairs(result.record.attempts)).toBe(2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerBoundedRepairsPart3(): void {
  it("delivers when the third repair fixes the outcome", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-repair-");
    try {
      fake.script((req) => fakeTurnResult(req, { text: "nothing" }));
      fake.script((req) => fakeTurnResult(req, { text: "still nothing" }));
      fake.script((req) => fakeTurnResult(req, { text: "still nothing" }));
      fake.script((req, ctx) => {
        ctx.writeOutcome({ status: "done", summary: "recovered on repair 3" });
        return fakeTurnResult(req);
      });

      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
        repairTurns: 3,
      });

      expect(fake.calls).toHaveLength(4);
      expect(result.outcome?.status).toBe("done");
      expect(result.outcome?.summary).toBe("recovered on repair 3");
      expect(result.record.attempts).toHaveLength(4);
      expect(countOutcomeRepairs(result.record.attempts)).toBe(3);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerBoundedRepairsPart4(): void {
  it("stops at once on a valid outcome", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-repair-");
    try {
      fake.script((req, ctx) => {
        ctx.writeOutcome({ status: "done", summary: "clean" });
        return fakeTurnResult(req);
      });

      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });

      expect(fake.calls).toHaveLength(1);
      expect(result.outcome?.summary).toBe("clean");
      expect(countOutcomeRepairs(result.record.attempts)).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerBoundedRepairsPart5(): void {
  it("accepts an outcome written just after the harness returns", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-repair-");
    try {
      fake.script((req) => {
        const outcomePath = req.outcomePath!;
        // The write lands after the turn returned, like a tool's flush racing
        // the harness's own exit.
        setTimeout(() => {
          fs.mkdirSync(path.dirname(outcomePath), { recursive: true });
          fs.writeFileSync(
            outcomePath,
            "status: done\nsummary: written late\n",
            "utf8",
          );
        }, 10);
        return fakeTurnResult(req, { text: "done" });
      });

      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });

      expect(fake.calls).toHaveLength(1);
      expect(result.outcome?.status).toBe("done");
      expect(result.outcome?.summary).toBe("written late");
      expect(result.record.repairFindings).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerBoundedRepairsPart6(): void {
  it("settles a missing outcome once for the whole turn", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-repair-");
    try {
      fake.script((req) => fakeTurnResult(req, { text: "nothing" }));
      fake.script((req) => fakeTurnResult(req, { text: "still nothing" }));
      fake.script((req) => fakeTurnResult(req, { text: "still nothing" }));
      const waits: number[] = [];

      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
        repairTurns: 2,
        sleep: async (ms) => {
          waits.push(ms);
        },
      });

      expect(fake.calls).toHaveLength(3);
      expect(waits).toEqual([OUTCOME_SETTLE_MS]);
      expect(result.outcome?.status).toBe("failed");
      expect(result.record.repairFindingsResolved).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

describe("agent turn prompt size", () => {
  agentTurnPromptSizePart2();
});

describe("bounded repairs", () => {
  registerBoundedRepairsPart1();

  registerBoundedRepairsPart2();

  registerBoundedRepairsPart3();

  registerBoundedRepairsPart4();

  registerBoundedRepairsPart5();

  registerBoundedRepairsPart6();
});
