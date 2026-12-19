import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import { TURN_MAP_MAX_PROMPT_BYTES } from "../../src/kernel/agent/turn-map.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import {
  collectSteered,
  steeredHosting,
} from "../../src/kernel/boundary-steer.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { goalPlan } from "../../src/kernel/plan-file.js";
import { latchPool } from "../../src/kernel/quota-pools.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor, setupAgentRuntime } from "./agent-runtime-fixtures.js";
import { makeGoal, stateOf } from "./e2e-helpers.js";
import { cleanupFlowRepo, makeRuntime } from "./s2-helpers.js";
import {
  ALPHA_PLAN,
  BETA_PLAN,
  GOAL_PLAN,
  SAGA_PROCESS,
} from "./saga-helpers.js";
import { tierRuntime } from "./tier-fallback-helpers.js";
import {
  cleanup,
  implementerVars,
  large,
  mapPathOf,
} from "./turn-map-helpers.js";

describe("turn continuation maps", () => {
  it("maps the repair ask's current findings and names the assignment", async () => {
    const { root, fake, runtime } =
      await setupAgentRuntime("factory-turn-map-");
    try {
      const finding = large("REPAIRFIND");
      let firstPrompt = "";
      let firstMap = "";
      let repair = "";
      let mapText = "";
      fake.script((req, ctx) => {
        firstPrompt = req.prompt;
        firstMap = fs.readFileSync(mapPathOf(req.prompt), "utf8");
        ctx.writeOutcome({ status: "done", summary: "first" });
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        repair = req.prompt;
        mapText = fs.readFileSync(mapPathOf(req.prompt), "utf8");
        ctx.writeOutcome({ status: "done", summary: "repaired" });
        return fakeTurnResult(req);
      });
      let validations = 0;
      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
        validate: () => (++validations === 1 ? [finding] : []),
      });

      expect(fake.calls).toHaveLength(2);
      const firstPromptBytes = Buffer.byteLength(firstPrompt, "utf8");
      const firstMapBytes = Buffer.byteLength(firstMap, "utf8");
      const repairMapBytes = Buffer.byteLength(mapText, "utf8");
      expect(repair).not.toBe(firstPrompt);
      expect(firstMap).not.toContain(finding);
      expect(firstMapBytes).not.toBe(repairMapBytes);
      expect(result.record.promptBytes).toBe(firstPromptBytes);
      expect(result.record.packBytes).toBe(firstMapBytes);
      expect(repair).not.toContain("REPAIRFIND");
      expect(repair).toContain("§findings");
      expect(mapText).toContain(finding);
      expect(mapText).toContain(
        `- task file: \`${implementerVars.task_path}\``,
      );
      expect(mapText).toContain(`- worktree: \`${root}\``);
      expect(result.outcome?.summary).toBe("repaired");
      // The repair map is transient: retired with the turn.
      expect(fs.existsSync(mapPathOf(repair))).toBe(false);
    } finally {
      await cleanup(root);
    }
  });

  it("keeps the first map readable through a live repair", async () => {
    const { root, fake, runtime } =
      await setupAgentRuntime("factory-turn-map-");
    try {
      let firstMapPath = "";
      let firstMapDuringRepair = "";
      fake.script((req, ctx) => {
        firstMapPath = mapPathOf(req.prompt);
        ctx.writeOutcome({ status: "done", summary: "first" });
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        // Live repair still resolves the first ask's pointer; the initial
        // chain ending must not retire maps early.
        firstMapDuringRepair = fs.readFileSync(firstMapPath, "utf8");
        ctx.writeOutcome({ status: "done", summary: "repaired" });
        return fakeTurnResult(req);
      });
      let validations = 0;
      await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: { ...implementerVars, front_pack: large("REPAIRKEEP") },
        expectation: "any",
        validate: () => (++validations === 1 ? ["repair please"] : []),
      });

      expect(fake.calls).toHaveLength(2);
      expect(firstMapDuringRepair).toContain("REPAIRKEEP");
      expect(fs.existsSync(firstMapPath)).toBe(false);
    } finally {
      await cleanup(root);
    }
  });

  it("maps a resumed ask and keeps its assignment inline", async () => {
    const { root, fake, runtime } =
      await setupAgentRuntime("factory-turn-map-");
    try {
      const session: SessionRef = {
        harness: "fake",
        id: "s-1",
        cwd: root,
        model: { id: "fake-implementer" },
        lastRequestStartedAt: new Date().toISOString(),
        retentionTier: "short",
        compacted: false,
      };
      let mapText = "";
      let promptBytes = 0;
      let mapBytes = 0;
      fake.script((req, ctx) => {
        mapText = fs.readFileSync(mapPathOf(req.prompt), "utf8");
        promptBytes = Buffer.byteLength(req.prompt, "utf8");
        mapBytes = Buffer.byteLength(mapText, "utf8");
        ctx.writeOutcome({ status: "done", summary: "resumed" });
        return fakeTurnResult(req);
      });
      const frontPack = large("RESUMEPACK");
      const baseGates = large("RESUMEGATE");
      const findings = large("RESUMEFIND");
      const result = await runAgentTurn(runtime, {
        target: resolveTurn(
          runtime,
          "implementer",
          "implementer",
          undefined,
          session,
        ),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 2 },
        vars: {
          ...implementerVars,
          front_pack: frontPack,
          base_gates: baseGates,
          findings,
        },
        expectation: "any",
        session,
      });

      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]!.session?.id).toBe("s-1");
      expect(result.record.promptBytes).toBe(promptBytes);
      expect(result.record.packBytes).toBe(mapBytes);
      const prompt = fake.calls[0]!.prompt;
      expect(mapText).toContain("continuing this session");
      expect(prompt).toContain(`\`${implementerVars.task_path}\``);
      expect(prompt).not.toContain("RESUMEPACK");
      expect(prompt).not.toContain("RESUMEGATE");
      expect(prompt).not.toContain("RESUMEFIND");
      expect(mapText).toContain(frontPack);
      expect(mapText).toContain(baseGates);
      expect(mapText).toContain(findings);
      expect(result.outcome?.summary).toBe("resumed");
    } finally {
      await cleanup(root);
    }
  });

  it("records the fresh fallback when the resumed primary is skipped", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      const session: SessionRef = {
        harness: "a",
        id: "resumed-a",
        cwd: t.repo.dir,
        model: { id: "ma" },
        lastRequestStartedAt: new Date().toISOString(),
        retentionTier: "short",
        compacted: false,
      };
      const target = resolveTurn(
        t.runtime,
        "implementer",
        "implementer",
        undefined,
        session,
      );
      expect(target.tiers.map((tier) => tier.harness.id)).toEqual(["a", "b"]);
      latchPool(t.runtime.exhaustedPools, "a+ma", Date.now() + 60_000);
      const frontPack = large("SKIPPRIMARY");
      let fallback = "";
      let mapText = "";
      let fallbackPromptBytes = 0;
      let fallbackMapBytes = 0;
      t.b.script((req, ctx) => {
        fallback = req.prompt;
        fallbackPromptBytes = Buffer.byteLength(req.prompt, "utf8");
        mapText = fs.readFileSync(mapPathOf(req.prompt), "utf8");
        fallbackMapBytes = Buffer.byteLength(mapText, "utf8");
        ctx.writeOutcome({ status: "done", summary: "fallback" });
        return fakeTurnResult(req);
      });
      const result = await runAgentTurn(t.runtime, {
        target,
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 2 },
        vars: { ...implementerVars, front_pack: frontPack },
        expectation: "any",
        session,
      });

      expect(t.a.calls).toHaveLength(0);
      expect(t.b.calls).toHaveLength(1);
      expect(t.b.calls[0]!.session).toBeUndefined();
      // A resumed primary would render the resume fragment; the fresh
      // fallback dispatches the initial ask and map instead.
      expect(fallback).not.toContain("continuing this session");
      expect(fallback).not.toContain("SKIPPRIMARY");
      expect(fallback).toContain("§front_pack");
      expect(mapText).toContain(frontPack);
      expect(mapText).toContain(
        `- task file: \`${implementerVars.task_path}\``,
      );
      expect(result.record.promptBytes).toBe(fallbackPromptBytes);
      expect(result.record.packBytes).toBe(fallbackMapBytes);
      expect(result.outcome?.summary).toBe("fallback");
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });
});

describe("turn continuation notes and hosted maps", () => {
  it("maps a last-call fix ask with its current findings", async () => {
    const { root, fake, runtime } =
      await setupAgentRuntime("factory-turn-map-");
    try {
      const lastCall = runtime.prompts.render("gate-last-call", {}).trim();
      const checks = large("GATECHECK");
      const findings = `${lastCall}\n\n${checks}`;
      let mapText = "";
      fake.script((req, ctx) => {
        mapText = fs.readFileSync(mapPathOf(req.prompt), "utf8");
        ctx.writeOutcome({ status: "done", summary: "fixed" });
        return fakeTurnResult(req);
      });
      await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 2 },
        vars: { ...implementerVars, findings },
        expectation: "any",
      });

      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]!.prompt).not.toContain(lastCall);
      expect(mapText).toContain(lastCall);
      expect(mapText).toContain(checks);
      expect(mapText).toContain(
        `- task file: \`${implementerVars.task_path}\``,
      );
    } finally {
      await cleanup(root);
    }
  });

  it("gives each hosted subarchitect its own epic map", async () => {
    const goal = makeGoal({ processYaml: SAGA_PROCESS });
    try {
      fs.writeFileSync(goal.planPath, GOAL_PLAN, "utf8");
      fs.mkdirSync(path.join(goal.goalDir, "epics"), { recursive: true });
      fs.writeFileSync(
        path.join(goal.goalDir, "epics/alpha.md"),
        ALPHA_PLAN,
        "utf8",
      );
      fs.writeFileSync(
        path.join(goal.goalDir, "epics/beta.md"),
        BETA_PLAN,
        "utf8",
      );
      const fake = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(goal.repo, "demo", { fake });
      const state = await stateOf(goal.goalDir);
      const hosting = await steeredHosting(runtime, {
        iteration: 1,
        turn: "boundary",
        epics: ["alpha", "beta"],
        goalPlanFile: goalPlan(goal.goalDir),
        planText: GOAL_PLAN,
        tasks: [],
        state,
        records: [],
        steers: new Map(),
      });
      expect(hosting).toBeDefined();
      const consults = hosting!.consults;
      const alpha = consults.find((consult) => consult.epic === "alpha")!;
      const beta = consults.find((consult) => consult.epic === "beta")!;
      expect(alpha.mapPath).toBeDefined();
      expect(beta.mapPath).toBeDefined();
      expect(alpha.mapPath).not.toBe(beta.mapPath);
      const alphaMap = fs.readFileSync(alpha.mapPath!, "utf8");
      const betaMap = fs.readFileSync(beta.mapPath!, "utf8");
      expect(alpha.promptBytes).toBe(Buffer.byteLength(alpha.prompt, "utf8"));
      expect(alpha.packBytes).toBe(Buffer.byteLength(alphaMap, "utf8"));
      expect(beta.promptBytes).toBe(Buffer.byteLength(beta.prompt, "utf8"));
      expect(beta.packBytes).toBe(Buffer.byteLength(betaMap, "utf8"));
      expect(alpha.prompt).toContain(
        `Context map prepared for you: \`${alpha.mapPath}\``,
      );
      expect(alpha.prompt).not.toContain("A complete outcome for this step:");
      expect(alphaMap).toContain("§outcome_schema");
      expect(alphaMap).toContain("decision: continue");
      expect(alphaMap).toContain(path.join("epics", "alpha.md"));
      expect(alphaMap).toContain(
        path.join("iterations", "1", "epics", "alpha", "context-pack.md"),
      );
      expect(alphaMap).not.toContain(path.join("epics", "beta.md"));
      expect(betaMap).toContain(path.join("epics", "beta.md"));
      expect(betaMap).not.toContain(path.join("epics", "alpha.md"));
      // A delivered child outcome is accepted under its own epic contract.
      fs.writeFileSync(
        alpha.outcomePath,
        JSON.stringify({
          status: "done",
          summary: "epic alpha planned",
          concerns: [],
          forward: [],
          decision: "continue",
        }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(goal.goalDir, "epics/alpha.md"),
        `${ALPHA_PLAN}\n## child edit\n`,
        "utf8",
      );
      const collected = await collectSteered(runtime, hosting!, {
        iteration: 1,
      });
      expect([...collected.delivered.keys()]).toEqual(["alpha"]);
      expect(collected.failure).toBeUndefined();
      const subarchitect = (await runtime.store.listRecords()).find(
        (record) => record.step === "subarchitect",
      );
      expect(subarchitect?.promptBytes).toBe(alpha.promptBytes);
      expect(subarchitect?.packBytes).toBe(Buffer.byteLength(alphaMap, "utf8"));
      expect(subarchitect?.iterationPackBytes).toBeNull();
      expect(fs.existsSync(alpha.outcomePath)).toBe(false);
      expect(fs.existsSync(alpha.mapPath!)).toBe(false);
      expect(fs.existsSync(beta.mapPath!)).toBe(false);
    } finally {
      await cleanup(goal.repo.dir);
    }
  });
});

describe("pointer accounting on chains", () => {
  it("records the dispatched UTF-8 instruction and immediate map bytes, not linked files", async () => {
    const base = makeTmp("factory-accounting-");
    try {
      const root = path.join(base, "gôal-✓");
      fs.mkdirSync(root, { recursive: true });
      const fake = new FakeHarness({ id: "fake" });
      const runtime = runtimeFor(fake, root);
      await runtime.store.ensureLayout();
      const taskPath = path.join(root, "tâche-✓.md");
      const frontPath = path.join(root, "frönt-pâck.md");
      const linkedTask = "linked task content\n".repeat(400);
      const linkedFront = "linked front content\n".repeat(400);
      fs.writeFileSync(taskPath, linkedTask, "utf8");
      fs.writeFileSync(frontPath, linkedFront, "utf8");
      let sent = "";
      let mapText = "";
      fake.script((req, ctx) => {
        sent = req.prompt;
        mapText = fs.readFileSync(mapPathOf(req.prompt), "utf8");
        ctx.writeOutcome({ status: "done", summary: "implemented" });
        return fakeTurnResult(req);
      });
      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: {
          ...implementerVars,
          task_path: taskPath,
          front_pack: frontPath,
          findings: large("ACCOUNTFIND"),
        },
        expectation: "any",
      });

      expect(result.record.promptBytes).toBe(Buffer.byteLength(sent, "utf8"));
      expect(result.record.promptBytes).toBeGreaterThan(sent.length);
      expect(result.record.packBytes).toBe(Buffer.byteLength(mapText, "utf8"));
      expect(result.record.packBytes).toBeGreaterThan(mapText.length);
      expect(mapText).toContain(taskPath);
      expect(mapText).toContain(frontPath);
      expect(mapText).not.toContain("linked task content");
      expect(mapText).not.toContain("linked front content");
      expect(Buffer.byteLength(sent, "utf8")).toBeLessThanOrEqual(
        TURN_MAP_MAX_PROMPT_BYTES,
      );
      expect(result.record.iterationPackBytes).toBeNull();
    } finally {
      await cleanup(base);
    }
  });

  it("records no prompt, map or iteration bytes when every leg skips", async () => {
    const { root, fake, runtime } = await setupAgentRuntime(
      "factory-accounting-skip-",
    );
    try {
      const base = resolveTurn(runtime, "implementer", "implementer");
      const primary = base.tiers[0]!;
      const fallback = {
        ...primary,
        model: { id: "fake-implementer-2" },
      };
      const target = { ...base, tiers: [primary, fallback] };
      latchPool(
        runtime.exhaustedPools,
        "fake+fake-implementer",
        Date.now() + 60_000,
      );
      latchPool(
        runtime.exhaustedPools,
        "fake+fake-implementer-2",
        Date.now() + 60_000,
      );
      const result = await runAgentTurn(runtime, {
        target,
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: { ...implementerVars, front_pack: large("ALLSKIP") },
        expectation: "any",
      });

      expect(fake.calls).toHaveLength(0);
      expect(result.record.stop).toMatchObject({
        kind: "infra",
        cause: "unavailable",
      });
      expect(result.record.promptBytes).toBeUndefined();
      expect(result.record.packBytes).toBeUndefined();
      expect(result.record.iterationPackBytes).toBeNull();
    } finally {
      await cleanup(root);
    }
  });
});
