import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import {
  collectSteered,
  steeredHosting,
} from "../../src/kernel/boundary-steer.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { latchFailedTier } from "../../src/kernel/flow-context-targets.js";
import { goalPlan } from "../../src/kernel/plan-file.js";
import { setupAgentRuntime } from "./agent-runtime-fixtures.js";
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
      let repair = "";
      let mapText = "";
      fake.script((req, ctx) => {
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
      fake.script((req, ctx) => {
        mapText = fs.readFileSync(mapPathOf(req.prompt), "utf8");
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
      const prompt = fake.calls[0]!.prompt;
      expect(prompt).toContain("continuing this session");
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

  it("maps the fallback ask when the primary is skipped", async () => {
    const t = await tierRuntime({
      harness: "a",
      model: "ma",
      fallbacks: [{ harness: "b", model: "mb" }],
    });
    try {
      const target = resolveTurn(t.runtime, "implementer", "implementer");
      latchFailedTier(t.runtime, target.tiers[0]!);
      const frontPack = large("SKIPPRIMARY");
      let fallback = "";
      let mapText = "";
      t.b.script((req, ctx) => {
        fallback = req.prompt;
        mapText = fs.readFileSync(mapPathOf(req.prompt), "utf8");
        ctx.writeOutcome({ status: "done", summary: "fallback" });
        return fakeTurnResult(req);
      });
      const result = await runAgentTurn(t.runtime, {
        target,
        cwd: t.repo.dir,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: { ...implementerVars, front_pack: frontPack },
        expectation: "any",
      });

      expect(t.a.calls).toHaveLength(0);
      expect(t.b.calls).toHaveLength(1);
      expect(fallback).not.toContain("SKIPPRIMARY");
      expect(fallback).toContain("§front_pack");
      expect(mapText).toContain(frontPack);
      expect(mapText).toContain(
        `- task file: \`${implementerVars.task_path}\``,
      );
      expect(result.outcome?.summary).toBe("fallback");
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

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
      expect(fs.existsSync(alpha.outcomePath)).toBe(false);
      expect(fs.existsSync(alpha.mapPath!)).toBe(false);
      expect(fs.existsSync(beta.mapPath!)).toBe(false);
    } finally {
      await cleanup(goal.repo.dir);
    }
  });
});
