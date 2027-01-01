import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { agentSession } from "../../src/kernel/agent-session.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { processOverrideSchema } from "../../src/kernel/config.js";
import { derive } from "../../src/kernel/derive.js";
import { boundaryTarget } from "../../src/kernel/flow-context.js";
import { runPlanCheck } from "../../src/kernel/plan-check.js";
import type { PlanCheckOrigin } from "../../src/kernel/types.js";
import {
  boundaryFixture,
  scriptCleanChecker,
  scriptConsult,
} from "./boundary-gate-helpers.js";
import { rec, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("per-agent session policy", () => {
  it("starts the owner and a specialist fresh, but carries the pack preparer across iterations", async () => {
    const { repo, goal } = setupFlowRepo({
      process: {
        freshSessionWhen: {
          architect: [{ newIteration: true }],
          inspection: [{ newIteration: true }],
          pm: [{ newIteration: true }],
        },
        architecture: {
          architectReturn: "never",
          flows: [
            {
              when: ["initial"],
              steps: [
                {
                  id: "indexer",
                  prompt: "pack-preparer",
                  alias: "architect",
                  preparesPack: true,
                },
                { id: "inspection", prompt: "review-code", alias: "architect" },
                { id: "architect" },
                { id: "pm" },
              ],
            },
          ],
        },
      },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const seen = new Map<string, (string | undefined)[]>();
      for (const iteration of [1, 2]) {
        for (const step of ["indexer", "inspection", "architect", "pm"]) {
          harness.script(
            (req, ctx) => {
              const ids = seen.get(step) ?? [];
              ids.push(req.session?.id);
              seen.set(step, ids);
              if (step === "architect") {
                fs.appendFileSync(
                  runtime.store.plans.path,
                  `# Plan ${iteration}\n`,
                );
                ctx.writeOutcome(outcome({ decision: "continue" }));
              } else {
                ctx.writeOutcome(
                  outcome(step === "indexer" ? { packFullSections: [] } : {}),
                );
              }
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step }) },
          );
        }
        const result = await runBoundary(runtime, {
          iteration,
          relaunch: false,
        });
        expect(result.decision).toBe("continue");
      }
      const records = await runtime.store.listRecords();
      const pack = records.find((r) => r.step === "indexer")!.session!;
      expect(pack.compacted).toBe(true);
      expect(seen.get("indexer")).toEqual([undefined, pack.id]);
      for (const step of ["architect", "inspection", "pm"]) {
        expect(seen.get(step)).toEqual([undefined, undefined]);
        const first = records.find(
          (r) => r.step === step && r.actor === "agent",
        )!;
        expect(first.session?.compacted).toBe(false);
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("reuses checker sessions by scope except at natural exhaustion, including repeated checks in one iteration", async () => {
    const { repo, goal } = setupFlowRepo({
      process: { freshSessionWhen: { plancheck: [{ dagExhausted: true }] } },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const state = derive([], [], runtime.configs.process.flows);
      let round = 0;
      const check = async (origin: PlanCheckOrigin, epic?: string) => {
        await runPlanCheck(runtime, {
          iteration: 2,
          round: ++round,
          state,
          origin,
          epic,
        });
        const call = harness.calls.at(-1)!;
        const record = (await runtime.store.listRecords()).at(-1)!;
        expect(record.outcome?.planCheck).toBeDefined();
        return { input: call.session?.id, output: record.session!.id };
      };
      const first = await check("follow-up-review");
      expect((await check("forced")).input).toBe(first.output);
      const alpha = await check("boundary", "alpha");
      expect(alpha.input).toBeUndefined();
      expect((await check("item-reject", "alpha")).input).toBe(alpha.output);
      expect((await check("item-reject")).input).toBe(first.output);
      const stalled = await check("wave-end");
      expect(stalled.input).toBeUndefined();
      expect((await check("follow-up-review")).input).toBe(stalled.output);
      expect((await check("boundary")).input).toBeUndefined();
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  for (const ready of [true, false]) {
    it(`uses actual dispatch eligibility at a boundary with ready work: ${ready}`, async () => {
      const { repo, harness, runtime } = await boundaryFixture({
        tasks: ready ? [task("alpha")] : [],
      });
      try {
        runtime.configs.process.freshSessionWhen = {
          plancheck: [{ dagExhausted: true }],
        };
        const state = derive(
          await runtime.store.listTasks(),
          [],
          runtime.configs.process.flows,
        );
        await runPlanCheck(runtime, {
          iteration: 1,
          state,
          round: 1,
          origin: "forced",
        });
        const prior = (await runtime.store.listRecords()).find(
          (r) => r.step === "plancheck",
        )!.session!;
        expect(prior.compacted).toBe(true);
        scriptCleanChecker(harness);
        scriptConsult(harness, runtime.store.goalDir);
        await runBoundary(runtime, { iteration: 2, relaunch: false });
        const checks = harness.calls.filter(whenTurn({ step: "plancheck" }));
        expect(checks).toHaveLength(2);
        expect(checks[1]!.session?.id).toBe(ready ? prior.id : undefined);
      } finally {
        cleanupFlowRepo(repo);
      }
    });
  }

  it("matches every field of one clause before dropping a compacted fallback leg", async () => {
    const { repo, goal } = setupFlowRepo({
      process: {
        freshSessionWhen: {
          architect: [
            { reason: "steer", newIteration: true, parity: "even" },
            { reason: "concerns" },
          ],
        },
      },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const primary = boundaryTarget(runtime, "architect");
      runtime.configs.run.aliases[primary.alias]!.fallbacks = [
        { model: "second" },
      ];
      const prior = rec(1, {
        step: "architect",
        slug: undefined,
        session: {
          id: "prior",
          harness: "fake",
          model: { id: "second" },
          cwd: runtime.paths.goalCheckout,
          compacted: true,
          retentionTier: "short",
          lastRequestStartedAt: new Date().toISOString(),
        },
      });
      const resolve = (
        iteration: number,
        reason: "steer" | "concerns" | "relaunch",
      ) =>
        agentSession(
          runtime,
          { step: "architect", iteration, reason },
          [prior],
          (session) => boundaryTarget(runtime, "architect", undefined, session),
        );
      expect((await resolve(1, "steer")).session?.id).toBe("prior");
      expect((await resolve(3, "steer")).session?.id).toBe("prior");
      expect((await resolve(2, "relaunch")).session?.id).toBe("prior");
      const fresh = await resolve(2, "steer");
      expect(fresh.target.model.id).toBe(primary.model.id);
      expect(fresh.session).toBeUndefined();
      expect(fresh.priorSessionDropped).toBeUndefined();
      expect((await resolve(1, "concerns")).session).toBeUndefined();
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("rejects misspelled fields and invalid trigger values rather than matching every launch", () => {
    for (const clause of [
      { newIteraton: true },
      { origin: "unrecognized" },
      { newIteration: "yes" },
    ]) {
      expect(
        processOverrideSchema.safeParse({
          freshSessionWhen: { sample: [clause] },
        }).success,
      ).toBe(false);
    }
  });
});
