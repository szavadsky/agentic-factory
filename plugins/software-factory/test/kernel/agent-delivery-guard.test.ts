import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { boundaryTarget, resolveTurn } from "../../src/kernel/flow-context.js";
import { frontClassTypesVar } from "../../src/kernel/front-type.js";
import { OUTCOME_SCHEMAS } from "../../src/kernel/outcome-schemas.js";
import { FOLD_VALIDITY_ASK } from "../../src/kernel/pm/concern-fold.js";
import { setupAgentRuntime } from "./agent-runtime-fixtures.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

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

const frontVars = {
  iteration: "1",
  intent_path: "/g/intent.md",
  plan_path: "/g/plan.md",
  tasks_dir: "/g/tasks",
  class_path: "/g/class.yaml",
  pack_path: "/g/iterations/1/context-pack.md",
  code_map_path: "/g/code-map.md",
  checkout: "/wt",
  setup_command: "none",
  gate_commands: "none",
  class_types: frontClassTypesVar({
    development: {
      flow: "implement-review",
      kind: "development",
      schema: "outcome",
      group: "g",
      useWhen: "work that lands after review",
    },
    trivial: {
      flow: "just-implement",
      kind: "development",
      schema: "outcome",
      group: "g",
      useWhen: "a small fully understood change",
    },
  }),
};

const pmVars = {
  iteration: "1",
  pm_mode: "derive",
  epic: "",
  epic_scoped: "false",
  epics_attributable: "false",
  intent_path: "/g/intent.md",
  pack_path: "/g/iterations/1/context-pack.md",
  pm_edit_rules: "",
  plans: "- goal: /g/plan.md",
  plan_diff: "none",
  tasks_dir: "/g/tasks",
  existing_tasks: "none",
  repair: "",
  steers: "none",
  steers_index: "none",
  concerns: "none",
  holds_dir: "/g/mailbox/holds",
  stalls: "none",
  plan_checks: "none",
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

function registerDeliveryGuardPart5(): void {
  it("omits the verdict and decision lines when a bare done delivers", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-guard-");
    try {
      fake.script((req) => fakeTurnResult(req, { text: "nothing" }));
      fake.script((req, ctx) => {
        ctx.writeOutcome({
          ending: { ending: "integrate" },
          summary: "recovered",
        });
        return fakeTurnResult(req);
      });

      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
        outcomeSchema: OUTCOME_SCHEMAS.implement,
      });

      expect(fake.calls).toHaveLength(2);
      const repair = promptWithFolder(fake.calls[1]!);
      expect(repair).not.toContain("verdict:");
      expect(repair).not.toContain("decision:");
      expect(result.outcome?.summary).toBe("recovered");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerDeliveryGuardPart6(): void {
  it("keeps the decision line but no verdict in an architect repair", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-guard-");
    try {
      let repair = "";
      fake.script((req) => fakeTurnResult(req, { text: "nothing" }));
      fake.script((req, ctx) => {
        repair = promptWithFolder(req);
        ctx.writeOutcome({
          status: "done",
          summary: "stopped",
          decision: "done",
        });
        return fakeTurnResult(req);
      });

      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "architect", round: 1 },
        vars,
        expectation: "architect",
        outcomeSchema: OUTCOME_SCHEMAS.architect,
      });

      expect(fake.calls).toHaveLength(2);
      expect(repair).toContain("decision: continue");
      expect(repair).toContain("decision: done");
      expect(repair).not.toContain("verdict:");
      expect(result.outcome?.decision).toBe("done");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerDeliveryGuardPart7(): void {
  it("names task files when a PM turn delivers no outcome", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-guard-");
    try {
      fake.script((req) => fakeTurnResult(req, { text: "nothing" }));
      fake.script((req) => fakeTurnResult(req, { text: "still nothing" }));
      fake.script((req) => fakeTurnResult(req, { text: "still nothing" }));
      fake.script((req) => fakeTurnResult(req, { text: "still nothing" }));

      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "pm"),
        cwd: root,
        meta: { iteration: 1, step: "pm", round: 1 },
        vars: pmVars,
        expectation: "any",
        repairTurns: 3,
      });

      expect(fake.calls).toHaveLength(4);
      expect(result.outcome?.status).toBe("failed");
      expect(result.outcome?.summary).toContain(
        "missing deliverable: task files",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerDeliveryGuardPart8(): void {
  it("names class, task, and pack when a front turn delivers no outcome", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-guard-");
    try {
      fake.script((req) => fakeTurnResult(req, { text: "nothing" }));
      fake.script((req) => fakeTurnResult(req, { text: "still nothing" }));
      fake.script((req) => fakeTurnResult(req, { text: "still nothing" }));
      fake.script((req) => fakeTurnResult(req, { text: "still nothing" }));

      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "front"),
        cwd: root,
        meta: { iteration: 1, step: "front", round: 1 },
        vars: frontVars,
        expectation: "any",
        repairTurns: 3,
      });

      expect(fake.calls).toHaveLength(4);
      expect(result.outcome?.status).toBe("failed");
      expect(result.outcome?.summary).toContain(
        "missing deliverable: class, task, and pack",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerDeliveryGuardPart9(): void {
  it("repairs an architect continue with no plan on disk, then fails naming the plan", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-guard-");
    try {
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      const turn = () =>
        runAgentTurn(runtime, {
          target: boundaryTarget(runtime, "architect"),
          cwd: root,
          meta: { iteration: 1, step: "architect", round: 1 },
          vars: { ...vars, plan_path: planPath },
          expectation: "architect",
          repairTurns: 3,
        });
      fake.script((req, ctx) => {
        ctx.writeOutcome({
          status: "done",
          summary: "go",
          decision: "continue",
        });
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        ctx.writeOutcome({
          status: "done",
          summary: "still going",
          decision: "continue",
        });
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        ctx.writeOutcome({
          status: "done",
          summary: "still going",
          decision: "continue",
        });
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        ctx.writeOutcome({
          status: "done",
          summary: "still going",
          decision: "continue",
        });
        return fakeTurnResult(req);
      });

      const result = await turn();

      expect(fake.calls).toHaveLength(4);
      const repair = promptWithFolder(fake.calls[1]!);
      expect(repair).toContain(`${planPath} does not exist`);
      expect(result.outcome?.status).toBe("failed");
      expect(result.outcome?.summary).toContain(`${planPath} does not exist`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

describe("delivery guard", () => {
  registerDeliveryGuardPart5();

  registerDeliveryGuardPart6();

  registerDeliveryGuardPart7();

  registerDeliveryGuardPart8();

  registerDeliveryGuardPart9();
});
