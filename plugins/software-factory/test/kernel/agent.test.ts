import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { logger } from "../../src/core/logger.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import type { KillEvidence } from "../../src/harness/types.js";
import {
  emptyUsage,
  FakeHarness,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { derive } from "../../src/kernel/derive.js";
import { boundaryTarget } from "../../src/kernel/flow-context.js";
import { writePriceCache } from "../../src/kernel/openrouter.js";
import { pricedRecord, type PriceTable } from "../../src/kernel/pricing.js";
import { createAcpxStub } from "../harness/acpx-stub.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";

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

function registerAgentTurnOutcomeDeliveryPart1(): void {
  it("repairs an invalid outcome once in the same session", async () => {
    const root = makeTmp("factory-agent-");
    const fake = new FakeHarness({ id: "fake" });
    const runtime = runtimeFor(fake, root);
    await runtime.store.ensureLayout();
    const planPath = path.join(runtime.store.goalDir, "plan.md");
    fs.writeFileSync(planPath, "# Plan\n", "utf8");
    fake.script((req) => {
      fs.writeFileSync(
        req.outcomePath!,
        "status: done\nsummary: no decision\n",
      );
      return fakeTurnResult(req, { usage: { in: 10 } });
    });
    fake.script((req, ctx) => {
      expect(req.session).toBeDefined();
      fs.writeFileSync(planPath, "# Plan\n\n## edited on repair\n", "utf8");
      ctx.writeOutcome({
        status: "done",
        summary: "fixed",
        decision: "continue",
      });
      return fakeTurnResult(req, { usage: { in: 3 } });
    });

    const result = await runAgentTurn(runtime, {
      target: boundaryTarget(runtime, "architect"),
      cwd: root,
      meta: { iteration: 1, step: "architect", round: 1 },
      vars: { ...vars, plan_path: planPath },
      expectation: "architect",
    });

    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]!.session?.id).toBe("fake-session-1");
    expect(result.outcome?.decision).toBe("continue");
    expect(result.record.usage?.in).toBe(13);
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function registerAgentTurnOutcomeDeliveryPart2(): void {
  it("records the acpx turn's persisted stdout transcript", async () => {
    const root = makeTmp("factory-agent-acpx-");
    const stub = createAcpxStub({
      modelBehaviors: {
        "local-host/lamp-mini-free": {
          reply:
            "```yaml\nstatus: done\nsummary: observed\ndecision: done\n```",
        },
      },
    });
    const sessionDir = path.join(root, "sessions");
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-a",
      binary: stub.binary,
      sessionDir,
      acpx: { agent: "agent-a" },
    });
    const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
    runtime.harnesses = new Map([["agent-a", harness]]);
    runtime.configs.run.aliases.architect = {
      harness: "agent-a",
      model: "local-host/lamp-mini-free",
    };
    await runtime.store.ensureLayout();
    const planPath = path.join(runtime.store.goalDir, "plan.md");
    fs.writeFileSync(planPath, "# Plan\n", "utf8");
    try {
      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...vars, plan_path: planPath },
        expectation: "architect",
      });

      expect(result.outcome?.status).toBe("done");
      const transcript = result.record.transcript;
      expect(transcript).toBeDefined();
      expect(transcript!.startsWith(`${sessionDir}${path.sep}`)).toBe(true);
      expect(fs.existsSync(transcript!)).toBe(true);
      // The record file, not only the in-memory result, carries the path.
      const records = await runtime.store.listRecords();
      expect(records.at(-1)?.transcript).toBe(transcript);
      // The recorded file is the prompt process's event stream.
      expect(fs.readFileSync(transcript!, "utf8")).toContain(
        '"method":"session/prompt"',
      );
    } finally {
      stub.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerAgentTurnOutcomeDeliveryPart3(): void {
  it("records the models a call served and prices each at its own row", async () => {
    const root = makeTmp("factory-agent-");
    const fake = new FakeHarness({ id: "fake" });
    const runtime = runtimeFor(fake, root);
    await runtime.store.ensureLayout();
    writePriceCache(path.join(root, "price-cache.json"), {
      "free/zero": { input: 0, cachedInput: 0, output: 0, reasoning: 0 },
      "paid/one": { input: 4, cachedInput: 0.2, output: 20, reasoning: 20 },
    });
    const planPath = path.join(runtime.store.goalDir, "plan.md");
    fs.writeFileSync(planPath, "# Plan\n", "utf8");
    fake.script((req) => {
      fs.writeFileSync(
        req.outcomePath!,
        "status: done\nsummary: served two models\ndecision: done\n",
      );
      return fakeTurnResult(req, {
        model: { id: "@free" },
        usage: { in: 2_000_000 },
        served: [
          {
            model: { id: "free/zero" },
            usage: { ...emptyUsage(), in: 1_000_000 },
          },
          {
            model: { id: "paid/one" },
            usage: { ...emptyUsage(), in: 1_000_000 },
          },
        ],
      });
    });

    const result = await runAgentTurn(runtime, {
      target: boundaryTarget(runtime, "architect"),
      cwd: root,
      meta: { iteration: 1, step: "architect", round: 1 },
      vars: { ...vars, plan_path: planPath },
      expectation: "architect",
    });

    // The configured alias stays the record's model; the served models are
    // measurement only and add no attempt hop.
    expect(result.record.model).toEqual({ id: "@free" });
    expect(result.record.attempts).toHaveLength(1);
    expect(result.record.served?.map((entry) => entry.model.id)).toEqual([
      "free/zero",
      "paid/one",
    ]);
    expect(result.record.served?.[1]?.usage.costUsd).toBeCloseTo(4, 10);
    expect(result.record.usage?.in).toBe(2_000_000);
    expect(result.record.usage?.costUsd).toBeCloseTo(4, 10);
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function registerAgentTurnOutcomeDeliveryPart4(): void {
  it("turns a second invalid outcome into failed after one reminder", async () => {
    const root = makeTmp("factory-agent-");
    const fake = new FakeHarness({ id: "fake" });
    const runtime = runtimeFor(fake, root);
    await runtime.store.ensureLayout();
    fake.script((req) => fakeTurnResult(req, { text: "nothing" }));
    fake.script((req) => fakeTurnResult(req, { text: "still nothing" }));

    const result = await runAgentTurn(runtime, {
      target: boundaryTarget(runtime, "architect"),
      cwd: root,
      meta: { iteration: 1, step: "architect", round: 1 },
      vars,
      expectation: "architect",
    });

    expect(fake.calls).toHaveLength(2);
    expect(result.outcome?.status).toBe("failed");
    expect(result.outcome?.summary).toContain("invalid outcome");
    expect(result.record.repairFindingsResolved).toBeUndefined();
    expect(derive([], await runtime.store.listRecords()).iteration).toBe(1);
    fs.rmSync(root, { recursive: true, force: true });
  });
}

function registerAgentTurnOutcomeDeliveryPart5(): void {
  it("persists kill evidence when SIGINT kills the acpx child mid-turn", async () => {
    const root = makeTmp("factory-agent-acpx-kill-");
    const stub = createAcpxStub({
      sigintOnPrompt: true,
      modelBehaviors: {
        "local-host/lamp-mini-free": {
          reply: "partial work before the kill",
        },
      },
    });
    const sessionDir = path.join(root, "sessions");
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-a",
      binary: stub.binary,
      sessionDir,
      acpx: { agent: "agent-a" },
    });
    const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
    runtime.harnesses = new Map([["agent-a", harness]]);
    runtime.configs.run.aliases.architect = {
      harness: "agent-a",
      model: "local-host/lamp-mini-free",
    };
    await runtime.store.ensureLayout();
    const planPath = path.join(runtime.store.goalDir, "plan.md");
    fs.writeFileSync(planPath, "# Plan\n", "utf8");
    try {
      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...vars, plan_path: planPath },
        expectation: "architect",
      });

      expect(result.record.stop).toMatchObject({
        kind: "infra",
        cause: "killed",
      });
      // The record file, not only the in-memory result, carries the evidence.
      const records = await runtime.store.listRecords();
      const persisted = records.at(-1)?.stop;
      expect(persisted).toMatchObject({
        kind: "infra",
        cause: "killed",
        evidence: {
          provenance: {
            origin: "external",
            timeoutTier: "none",
            abortSignal: "not-fired",
          },
        },
      });
      const evidence = (persisted as { evidence?: KillEvidence }).evidence;
      expect(evidence?.stderrTail).toContain("[acpx] interrupted");
      expect(evidence?.stderrTail).not.toContain("hunter2secret");
      expect(evidence?.transcriptTail.length).toBeGreaterThan(0);
      expect(evidence?.provenance.missing.join(" ")).toContain("sender");
      if (persisted?.kind !== "infra")
        throw new Error("expected an infra stop");
      expect(persisted.details?.length ?? 0).toBeLessThanOrEqual(501);
    } finally {
      stub.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerAgentTurnOutcomeDeliveryPart6(): void {
  it("stores top-level usage as the sum of priced attempts for a fallback turn", async () => {
    const root = makeTmp("factory-agent-attempts-");
    const fake = new FakeHarness({ id: "fake" });
    const runtime = runtimeFor(fake, root);
    await runtime.store.ensureLayout();
    const table: PriceTable = {
      "paid/a": { input: 4, cachedInput: 0.2, output: 20, reasoning: 20 },
      "paid/b": { input: 10, cachedInput: 0.5, output: 50, reasoning: 50 },
    };
    writePriceCache(path.join(root, "price-cache.json"), table);
    const planPath = path.join(runtime.store.goalDir, "plan.md");
    fs.writeFileSync(planPath, "# Plan\n", "utf8");
    fake.script((req) => {
      fs.writeFileSync(
        req.outcomePath!,
        "status: done\nsummary: fallback\nconcerns: []\ndecision: done\n",
      );
      return fakeTurnResult(req, {
        model: { id: "paid/b" },
        usage: { ...emptyUsage(), in: 2_000_000, costUsd: 0 },
        attempts: [
          {
            model: { id: "paid/a" },
            stop: { kind: "infra", cause: "quota" },
            usage: { ...emptyUsage(), in: 1_000_000, costUsd: 0 },
          },
          {
            model: { id: "paid/b" },
            stop: { kind: "done" },
            usage: { ...emptyUsage(), in: 1_000_000, costUsd: 0 },
          },
        ],
      });
    });
    try {
      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...vars, plan_path: planPath },
        expectation: "architect",
      });
      // Each attempt is priced at its own model: $4 + $10, not the aggregate
      // 2M tokens at the final model's $10 row ($20).
      expect(result.record.usage?.costUsd).toBeCloseTo(14, 10);
      expect(result.record.usage?.listCostUsd).toBeCloseTo(14, 10);
      expect(result.record.attempts?.[0]?.usage.costUsd).toBeCloseTo(4, 10);
      expect(result.record.attempts?.[1]?.usage.costUsd).toBeCloseTo(10, 10);
      const recomputed = pricedRecord(result.record, table);
      expect(recomputed.usage.costUsd).toBeCloseTo(14, 10);
      expect(recomputed.usage.listCostUsd).toBeCloseTo(14, 10);
      const persisted = (await runtime.store.listRecords()).at(-1);
      expect(persisted?.usage?.costUsd).toBeCloseTo(14, 10);
      expect(persisted?.usage?.listCostUsd).toBeCloseTo(14, 10);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerAgentTurnStatusFailureTest(): void {
  it("does not fail the turn when the status projection fails", async () => {
    const root = makeTmp("factory-agent-status-fail-");
    const fake = new FakeHarness({ id: "fake" });
    const runtime = runtimeFor(fake, root);
    await runtime.store.ensureLayout();
    fs.writeFileSync(
      path.join(runtime.store.goalDir, "status.json"),
      "prior\n",
      "utf8",
    );
    const originalRename = fs.promises.rename.bind(fs.promises);
    fs.promises.rename = (async (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to).endsWith("status.json")) {
        const err = new Error("status rename blocked") as Error & {
          code: string;
        };
        err.code = "ENOENT";
        throw err;
      }
      return originalRename(from, to);
    }) as typeof fs.promises.rename;
    const loggerSpy = spyOn(logger, "warn").mockImplementation(() => {});
    const planPath = path.join(root, "plan.md");
    fs.writeFileSync(planPath, "# Plan\n", "utf8");
    fake.script((req) => {
      fs.writeFileSync(
        req.outcomePath!,
        "status: done\nsummary: no decision\n",
      );
      return fakeTurnResult(req, { usage: { in: 10 } });
    });
    fake.script((req, ctx) => {
      fs.writeFileSync(planPath, "# Plan\n\n## edited on repair\n", "utf8");
      ctx.writeOutcome({
        status: "done",
        summary: "made it",
        decision: "continue",
      });
      return fakeTurnResult(req, { usage: { in: 3 } });
    });
    try {
      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...vars, plan_path: planPath },
        expectation: "architect",
      });

      expect(result.outcome?.status).toBe("done");
      expect(
        fs.readFileSync(
          path.join(runtime.store.goalDir, "status.json"),
          "utf8",
        ),
      ).toBe("prior\n");
      const callText = (call: unknown[]): string =>
        call
          .map((arg) => {
            if (typeof arg === "string") return arg;
            if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
            try {
              return JSON.stringify(arg) ?? String(arg);
            } catch {
              return String(arg);
            }
          })
          .join(" ");
      expect(
        loggerSpy.mock.calls.some(
          (call) =>
            callText(call as unknown[]).includes("status refresh failed") &&
            callText(call as unknown[]).includes("status rename blocked") &&
            callText(call as unknown[]).includes("turn-start"),
        ),
      ).toBe(true);
    } finally {
      loggerSpy.mockRestore();
      fs.promises.rename = originalRename;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

describe("agent turn outcome delivery", () => {
  registerAgentTurnOutcomeDeliveryPart1();

  registerAgentTurnOutcomeDeliveryPart2();

  registerAgentTurnOutcomeDeliveryPart3();

  registerAgentTurnOutcomeDeliveryPart4();

  registerAgentTurnOutcomeDeliveryPart5();

  registerAgentTurnOutcomeDeliveryPart6();

  registerAgentTurnStatusFailureTest();
});
