import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { boundaryTarget, resolveTurn } from "../../src/kernel/flow-context.js";
import { reviewOutput } from "../../src/kernel/output-kind.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor, setupAgentRuntime } from "./agent-runtime-fixtures.js";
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

const reviewerVars = {
  task_path: "/g/tasks/a.md",
  worktree: "/wt/a",
  base_hash: "aaa",
  head_hash: "bbb",
  round: "1",
  max_rounds: "2",
  base_gates: "not recorded",
  prior_findings: "",
  upscope_ask: "",
  last_call: "false",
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

async function resolvesDebtClosedIdAgainstRecordsPart1(
  runtime: KernelRuntime,
  fake: FakeHarness,
  root: string,
) {
  const seed = await runtime.store.startRecord({
    iteration: 1,
    slug: "a",
    step: "review",
    round: 1,
    actor: "agent",
    alias: "reviewer",
    model: { id: "fake" },
  });
  await seed.finish({
    stop: { kind: "done" },
    outcome: {
      ending: { ending: "integrate" },
      summary: "raised a debt",
      concerns: [
        {
          kind: "debt",
          text: "shim in the writer",
        },
      ],
      forward: [],
      verdict: "approve",
    },
  });
  const debtId = `${path.basename(seed.dir)}#1`;

  fake.script((req, ctx) => {
    ctx.writeOutcome({
      ending: { ending: "integrate" },
      summary: "closed",
      debtClosed: [{ id: debtId, reason: "shim removed" }],
    });
    return fakeTurnResult(req);
  });
  await runAgentTurn(runtime, {
    target: resolveTurn(runtime, "implementer", "implementer"),
    cwd: root,
    meta: { iteration: 1, slug: "b", step: "implement", round: 1 },
    vars: implementerVars,
    expectation: "any",
  });
  expect(fake.calls).toHaveLength(1);
}

async function resolvesDebtClosedIdAgainstRecordsPart2(
  runtime: KernelRuntime,
  fake: FakeHarness,
  root: string,
) {
  fake.script((req, ctx) => {
    ctx.writeOutcome({
      ending: { ending: "integrate" },
      summary: "closed the wrong id",
      debtClosed: [{ id: "nope#1", reason: "shim removed" }],
    });
    return fakeTurnResult(req);
  });
  let repairAsk = "";
  fake.script((req, ctx) => {
    repairAsk = promptWithFolder(req);
    ctx.writeOutcome({ ending: { ending: "integrate" }, summary: "repaired" });
    return fakeTurnResult(req);
  });
  const repaired = await runAgentTurn(runtime, {
    target: resolveTurn(runtime, "implementer", "implementer"),
    cwd: root,
    meta: { iteration: 1, slug: "c", step: "implement", round: 1 },
    vars: implementerVars,
    expectation: "any",
  });
  expect(fake.calls).toHaveLength(3);
  expect(repairAsk).toContain(
    "- unknown debt id: nope#1: no ingested debt concern has that id",
  );
  expect(repaired.outcome?.summary).toBe("repaired");
}

function registerAgentTurnOutcomeDeliveryPart6(): void {
  it("takes turn timeouts from the alias, and a step may override them", async () => {
    const root = makeTmp("factory-agent-");
    const fake = new FakeHarness({ id: "fake" });
    const overlay = path.join(root, ".factory", "prompts", "top", "messages");
    fs.mkdirSync(overlay, { recursive: true });
    fs.writeFileSync(path.join(overlay, "silence-probe.md"), "overlay probe\n");
    const runtime = runtimeFor(fake, root);
    await runtime.store.ensureLayout();
    const turn = async (timeouts?: {
      responseMs: number;
      noProgressMs: number;
      abortMs: number;
    }) => {
      fake.script((req, ctx) => {
        ctx.writeOutcome({
          status: "done",
          summary: "ok",
          decision: "done",
        });
        return fakeTurnResult(req);
      });
      return runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars,
        expectation: "architect",
        ...(timeouts ? { timeouts } : {}),
      });
    };

    await turn();
    expect(fake.calls[0]!.timeouts).toEqual({
      responseMs: 5 * 60_000,
      noProgressMs: 20 * 60_000,
      abortMs: 6 * 60 * 60_000,
    });
    expect(fake.calls[0]!.silenceProbe?.text).toBe("overlay probe");
    expect(fake.calls[0]!.silenceProbe?.parseMinutes("Silent 5")).toBe(5);
    runtime.configs.run.aliases.architect!.timeouts = {
      responseMs: 0,
      noProgressMs: 111,
      abortMs: 222,
    };
    await turn();
    expect(fake.calls[1]!.timeouts).toEqual({
      responseMs: 0,
      noProgressMs: 111,
      abortMs: 222,
    });
    await turn({ responseMs: 0, noProgressMs: 7, abortMs: 9 });
    expect(fake.calls[2]!.timeouts).toEqual({
      responseMs: 0,
      noProgressMs: 7,
      abortMs: 9,
    });
    removeTreeSync(root);
  });
}

function registerDeliveryGuardPart1(): void {
  it("repairs a verdict-less review from the template, then fails naming the verdict", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-guard-");
    try {
      let repair = "";
      fake.script((req, ctx) => {
        ctx.writeOutcome({
          ending: { ending: "integrate" },
          summary: "looks fine",
        });
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        repair = promptWithFolder(req);
        ctx.writeOutcome({
          ending: { ending: "integrate" },
          summary: "still no verdict",
        });
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        ctx.writeOutcome({
          ending: { ending: "integrate" },
          summary: "still no verdict",
        });
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        ctx.writeOutcome({
          ending: { ending: "integrate" },
          summary: "still no verdict",
        });
        return fakeTurnResult(req);
      });

      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "reviewer", "reviewer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "review", round: 1 },
        vars: reviewerVars,
        output: reviewOutput,
        repairTurns: 3,
      });

      expect(fake.calls).toHaveLength(4);
      expect(repair).toContain("- verdict is required on a completed review");
      expect(repair).toContain("verdict: approve");
      expect(repair).toContain("verdict: changes");
      expect(result.outcome?.status).toBe("failed");
      expect(result.outcome?.summary).toContain("verdict is required");
    } finally {
      removeTreeSync(root);
    }
  });
}

function registerDeliveryGuardPart2(): void {
  it("refuses a changes verdict on the last review call and names it in the repair", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-guard-");
    try {
      let repairAsk = "";
      for (let attempt = 0; attempt < 2; attempt += 1) {
        fake.script((req, ctx) => {
          if (attempt === 1) repairAsk = promptWithFolder(req);
          ctx.writeOutcome({
            ending: { ending: "integrate" },
            summary: "more work remains",
            verdict: "changes",
          });
          return fakeTurnResult(req);
        });
      }

      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "reviewer", "reviewer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "review", round: 3 },
        vars: {
          ...reviewerVars,
          round: "3",
          max_rounds: "3",
          last_call: "true",
        },
        output: reviewOutput,
        lastCall: true,
        repairTurns: 1,
      });

      expect(fake.calls).toHaveLength(2);
      expect(repairAsk).toContain(
        '- verdict "changes" is not available on the last review call: approve with concerns, or reject',
      );
      expect(result.record.repairFindings).toContain(
        'verdict "changes" is not available on the last review call: approve with concerns, or reject',
      );
      expect(result.outcome?.status).toBe("failed");
      expect(result.outcome?.summary).toContain(
        'verdict "changes" is not available on the last review call',
      );
    } finally {
      removeTreeSync(root);
    }
  });
}

function registerDeliveryGuardPart3(): void {
  it("resolves a debtClosed id against the records and repairs an unknown one", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-guard-");
    try {
      await resolvesDebtClosedIdAgainstRecordsPart1(runtime, fake, root);
      await resolvesDebtClosedIdAgainstRecordsPart2(runtime, fake, root);
    } finally {
      removeTreeSync(root);
    }
  });
}

function registerDeliveryGuardPart4(): void {
  it("refuses a debt raised and closed in the same record", async () => {
    const { root, fake, runtime } = await setupAgentRuntime("factory-guard-");
    try {
      let ownId = "";
      fake.script((req, ctx) => {
        if (!req.outcomePath) throw new Error("turn has no outcome path");
        ownId = `${path.basename(path.dirname(path.dirname(req.outcomePath)))}#1`;
        ctx.writeOutcome({
          ending: { ending: "integrate" },
          summary: "raised and closed its own debt",
          concerns: [
            {
              kind: "debt",
              text: "shim in the reader",
            },
          ],
          debtClosed: [{ id: ownId, reason: "shim removed" }],
        });
        return fakeTurnResult(req);
      });
      let repairAsk = "";
      fake.script((req, ctx) => {
        repairAsk = promptWithFolder(req);
        ctx.writeOutcome({
          ending: { ending: "integrate" },
          summary: "repaired",
        });
        return fakeTurnResult(req);
      });
      const repaired = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });
      expect(ownId).not.toBe("");
      expect(fake.calls).toHaveLength(2);
      expect(repairAsk).toContain(
        `- unknown debt id: ${ownId}: no ingested debt concern has that id`,
      );
      expect(repaired.outcome?.summary).toBe("repaired");
    } finally {
      removeTreeSync(root);
    }
  });
}

describe("agent turn outcome delivery", () => {
  registerAgentTurnOutcomeDeliveryPart6();
});

describe("delivery guard", () => {
  registerDeliveryGuardPart1();

  registerDeliveryGuardPart2();

  registerDeliveryGuardPart3();

  registerDeliveryGuardPart4();
});
