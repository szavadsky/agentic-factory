import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { boundaryTarget, resolveTurn } from "../../src/kernel/flow-context.js";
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

function invalidYaml(line: string): string {
  return `status: [unclosed ${line}\nsummary: x\n`;
}

function registerBoundedRepairsPart7(): void {
  it("carries each repair latest YAML finding verbatim with line and column", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-repair-");
    try {
      const firstBad = invalidYaml("one");
      const secondBad = `status: done\nsummary: [bad\n: oops\n`;
      let firstAsk = "";
      let secondAsk = "";
      fake.script((req) => {
        fs.writeFileSync(req.outcomePath!, firstBad, "utf8");
        return fakeTurnResult(req);
      });
      fake.script((req) => {
        firstAsk = promptWithFolder(req);
        fs.writeFileSync(req.outcomePath!, secondBad, "utf8");
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        secondAsk = promptWithFolder(req);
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
        repairTurns: 2,
      });

      expect(fake.calls).toHaveLength(3);
      expect(result.outcome?.summary).toBe("recovered");
      expect(firstAsk).toContain("not valid YAML");
      expect(firstAsk).toMatch(/line \d+, column \d+/);
      expect(secondAsk).toContain("not valid YAML");
      expect(secondAsk).toMatch(/line \d+, column \d+/);
      expect(secondAsk).not.toContain(firstBad.trim());
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerBoundedRepairsPart8(): void {
  it("lets a task repairTurns override shrink the loop", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-repair-");
    try {
      fake.script((req) => fakeTurnResult(req, { text: "nothing" }));
      const zero = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
        repairTurns: 0,
      });
      expect(fake.calls).toHaveLength(1);
      expect(zero.outcome?.status).toBe("failed");

      fake.script((req) => fakeTurnResult(req, { text: "nothing" }));
      fake.script((req) => fakeTurnResult(req, { text: "still nothing" }));
      const one = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "b", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
        repairTurns: 1,
      });
      expect(fake.calls).toHaveLength(3);
      expect(one.outcome?.status).toBe("failed");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerBoundedRepairsPart9(): void {
  it("spends no repair on refusal or cancelled stops", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-repair-");
    try {
      fake.script((req) =>
        fakeTurnResult(req, { stop: { kind: "refusal", details: "no" } }),
      );
      const refused = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });
      expect(fake.calls).toHaveLength(1);
      expect(refused.outcome).toBeUndefined();

      fake.script((req) =>
        fakeTurnResult(req, { stop: { kind: "cancelled" } }),
      );
      const cancelled = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 2 },
        vars: implementerVars,
        expectation: "any",
      });
      expect(fake.calls).toHaveLength(2);
      expect(cancelled.outcome).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerBoundedRepairsPart10(): void {
  it("ends the loop when a repair is interrupted without an outcome", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-repair-");
    try {
      fake.script((req) => fakeTurnResult(req, { text: "nothing" }));
      fake.script((req) =>
        fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
      );

      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });

      expect(fake.calls).toHaveLength(2);
      expect(result.outcome).toBeUndefined();
      expect(result.record.stop).toEqual({ kind: "infra", cause: "quota" });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerBoundedRepairsPart11(): void {
  it("checks the architect plan finding on every repair round", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-repair-");
    try {
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n", "utf8");
      let firstRepairAsk = "";
      let secondRepairAsk = "";
      fake.script((req, ctx) => {
        ctx.writeOutcome({
          status: "done",
          summary: "go",
          decision: "continue",
        });
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        firstRepairAsk = promptWithFolder(req);
        ctx.writeOutcome({
          status: "done",
          summary: "still going",
          decision: "continue",
        });
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        secondRepairAsk = promptWithFolder(req);
        fs.writeFileSync(planPath, "# Plan\n\n## alpha\n", "utf8");
        ctx.writeOutcome({
          status: "done",
          summary: "fixed",
          decision: "continue",
        });
        return fakeTurnResult(req);
      });

      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...vars, plan_path: planPath },
        expectation: "architect",
        repairTurns: 2,
      });

      expect(fake.calls).toHaveLength(3);
      expect(result.outcome?.decision).toBe("continue");
      expect(firstRepairAsk).toContain("is unchanged since the turn started");
      expect(secondRepairAsk).toContain("is unchanged since the turn started");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerRepairFindingsAndLaunchKindsPart1(): void {
  it("marks repair findings resolved when the repair delivers", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-launch-");
    try {
      fake.script((req) => {
        fs.writeFileSync(
          req.outcomePath!,
          "status: [unclosed\nsummary: x\n",
          "utf8",
        );
        return fakeTurnResult(req);
      });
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
      });

      expect(fake.calls).toHaveLength(2);
      expect(result.outcome?.ending).toEqual({ ending: "integrate" });
      expect(result.record.repairFindings?.join("\n")).toContain(
        "not valid YAML",
      );
      expect(result.record.repairFindings?.join("\n")).toMatch(
        /line \d+, column \d+/,
      );
      // The reminder delivered: the finding stays for the incident count and
      // reads as resolved, so the launch did not fail.
      expect(result.record.repairFindingsResolved).toBe(true);
      expect(result.record.launchKind).toBeUndefined();
      const reread = await runtime.store.listRecords();
      const stored = reread.find((r) => r.seq === result.record.seq);
      expect(stored?.repairFindings).toEqual(result.record.repairFindings);
      expect(stored?.repairFindingsResolved).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerRepairFindingsAndLaunchKindsPart2(): void {
  it("leaves a genuine infra stop out of the glitch class", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-launch-");
    try {
      fake.script((req) =>
        fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
      );

      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });

      expect(result.outcome).toBeUndefined();
      // A quota stop names a genuine infra failure; only a zero-usage,
      // no-output glitch takes the glitch launch kind.
      expect(result.record.launchKind).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

describe("bounded repairs", () => {
  registerBoundedRepairsPart7();

  registerBoundedRepairsPart8();

  registerBoundedRepairsPart9();

  registerBoundedRepairsPart10();

  registerBoundedRepairsPart11();
});

describe("repair findings and launch kinds", () => {
  registerRepairFindingsAndLaunchKindsPart1();

  registerRepairFindingsAndLaunchKindsPart2();
});
