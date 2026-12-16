import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { boundaryTarget, resolveTurn } from "../../src/kernel/flow-context.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor, setupAgentRuntime } from "./agent-runtime-fixtures.js";
import { cleanup, mapPathOf, promptWithMap } from "./turn-map-helpers.js";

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

async function repairsArchitectContinueOverPart1(
  runtime: KernelRuntime,
  root: string,
  fake: FakeHarness,
) {
  const captured: { repair?: string } = {};
  const planPath = path.join(runtime.store.goalDir, "plan.md");
  fs.writeFileSync(planPath, "# Plan\n", "utf8");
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
    captured.repair = promptWithMap(req);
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

  return { planPath, turn, captured };
}

async function repairsArchitectContinueOverPart2(
  fake: FakeHarness,
  scope: Awaited<ReturnType<typeof repairsArchitectContinueOverPart1>>,
) {
  const { turn, planPath } = scope;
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
  const repair = scope.captured.repair ?? promptWithMap(fake.calls[1]!);
  expect(repair).toContain(`${planPath} is unchanged since the turn started`);
  expect(result.outcome?.status).toBe("failed");
  expect(result.outcome?.summary).toContain(
    `${planPath} is unchanged since the turn started`,
  );
}

function agentTurnPromptSizePart1() {
  it("records prompt bytes on every agent step", async () => {
    const root = makeTmp("factory-agent-");
    const fake = new FakeHarness({ id: "fake" });
    const runtime = runtimeFor(fake, root);
    await runtime.store.ensureLayout();
    let mapBytes = 0;
    fake.script((req, ctx) => {
      mapBytes = Buffer.byteLength(
        fs.readFileSync(mapPathOf(req.prompt), "utf8"),
        "utf8",
      );
      ctx.writeOutcome({ status: "done", summary: "ok" });
      return fakeTurnResult(req);
    });

    const result = await runAgentTurn(runtime, {
      target: resolveTurn(runtime, "implementer", "implementer"),
      cwd: root,
      meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
      vars: implementerVars,
      expectation: "any",
    });

    expect(result.record.promptBytes).toBe(
      Buffer.byteLength(fake.calls[0]!.prompt, "utf8"),
    );
    expect(result.record.promptBytes).toBeGreaterThan(0);
    expect(result.record.packBytes).toBe(mapBytes);
    expect(result.record.iterationPackBytes).toBeNull();
    await cleanup(root);
  });
}

function registerDeliveryGuardPart10(): void {
  it("repairs an architect continue over an untouched plan, then fails naming the plan edit", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-guard-");
    try {
      const scope1 = await repairsArchitectContinueOverPart1(
        runtime,
        root,
        fake,
      );
      await repairsArchitectContinueOverPart2(fake, scope1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerDeliveryGuardPart11(): void {
  it("spends no repair turn when the architect edits or creates the continued plan", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-guard-");
    try {
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n", "utf8");
      fake.script((req, ctx) => {
        fs.writeFileSync(planPath, "# Plan\n\n## alpha\n", "utf8");
        ctx.writeOutcome({
          status: "done",
          summary: "go",
          decision: "continue",
        });
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        fs.writeFileSync(planPath, "# Plan v2\n", "utf8");
        ctx.writeOutcome({
          status: "done",
          summary: "replanned",
          decision: "continue",
        });
        return fakeTurnResult(req);
      });

      const edited = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...vars, plan_path: planPath },
        expectation: "architect",
      });
      expect(edited.outcome?.decision).toBe("continue");
      fs.rmSync(planPath);
      const created = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 2, step: "architect", round: 1 },
        vars: { ...vars, plan_path: planPath },
        expectation: "architect",
      });
      expect(created.outcome?.decision).toBe("continue");
      expect(fake.calls).toHaveLength(2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerDeliveryGuardPart12(): void {
  it("compares the repair turn against the pre-turn plan, not the first attempt's", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-guard-");
    try {
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n", "utf8");
      fake.script((req) => {
        fs.writeFileSync(planPath, "# Plan\n\n## alpha\n", "utf8");
        fs.writeFileSync(
          req.outcomePath!,
          "status: done\nsummary: no decision\n",
        );
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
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
      });

      expect(fake.calls).toHaveLength(2);
      expect(result.outcome?.decision).toBe("continue");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerDeliveryGuardPart13(): void {
  it("spends no repair turn when the architect stops without touching the plan", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-guard-");
    try {
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n", "utf8");
      fake.script((req, ctx) => {
        ctx.writeOutcome({ status: "done", summary: "met", decision: "done" });
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        fs.rmSync(planPath);
        ctx.writeOutcome({
          status: "blocked",
          summary: "stuck",
          decision: "blocked",
        });
        return fakeTurnResult(req);
      });

      const doneTurn = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...vars, plan_path: planPath },
        expectation: "architect",
      });
      expect(doneTurn.outcome?.decision).toBe("done");
      const blockedTurn = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 2, step: "architect", round: 1 },
        vars: { ...vars, plan_path: planPath },
        expectation: "architect",
      });
      expect(blockedTurn.outcome?.decision).toBe("blocked");
      expect(fake.calls).toHaveLength(2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

describe("delivery guard", () => {
  registerDeliveryGuardPart10();

  registerDeliveryGuardPart11();

  registerDeliveryGuardPart12();

  registerDeliveryGuardPart13();
});

describe("agent turn prompt size (delivery guard)", () => {
  agentTurnPromptSizePart1();
});
