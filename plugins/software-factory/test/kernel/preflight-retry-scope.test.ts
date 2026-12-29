import { describe, expect, it, spyOn } from "bun:test";
import { logger } from "../../src/core/logger.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { retryPreflightAuthProbes } from "../../src/kernel/preflight-fault-retry.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function transientWarning(alias: string, model: string) {
  return {
    alias,
    leg: `aliases.${alias}`,
    primary: true,
    message: `auth probe failed for model "${model}" on harness "fake": upstream auth outage`,
    fault: "transient" as const,
    harness: "fake",
    model,
  };
}

describe("preflight auth retry scope", () => {
  it("retries transient auth warnings only for aliases the effective flow reaches", async () => {
    const { repo, goal } = setupFlowRepo({
      limits: { infraRetrySeconds: 0.02 },
    });
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const activeModels = new Set([
        "fake-impl",
        "fake-impl-b",
        "fake-esc",
        "fake-fallback",
      ]);
      const authCalls: Record<string, number> = {};
      let infraCalls = 0;
      const fake = new FakeHarness({
        id: "fake",
        auth: (model) => {
          authCalls[model.id] = (authCalls[model.id] ?? 0) + 1;
          if (!activeModels.has(model.id)) {
            return {
              ok: false,
              details: "upstream auth outage",
              fault: "transient",
            };
          }
          return authCalls[model.id]! < 2
            ? {
                ok: false,
                details: "upstream auth outage",
                fault: "transient",
              }
            : { ok: true };
        },
      });
      fake.script(
        (req, ctx) => {
          infraCalls += 1;
          ctx.writeOutcome(outcome({ summary: "probe infra turn" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "infra" }), fallback: true },
      );
      const runtime = await makeRuntime(repo, goal, { fake });
      const sleeps: number[] = [];
      runtime.sleep = async (ms) => {
        sleeps.push(ms);
      };
      const aliases = runtime.configs.run.aliases;
      aliases["implementer"]!.fallbacks = [{ alias: "implementer-fallback" }];
      aliases["implementer-esc"] = { harness: "fake", model: "fake-esc" };
      aliases["implementer-fallback"] = {
        harness: "fake",
        model: "fake-fallback",
      };
      aliases["tester-off"] = { harness: "fake", model: "fake-tester-off" };
      aliases["inactive-primary"] = {
        harness: "fake",
        model: "fake-inactive",
      };
      aliases["inactive-alt"] = {
        harness: "fake",
        model: "fake-inactive-alt",
      };
      aliases["inactive-esc"] = {
        harness: "fake",
        model: "fake-inactive-esc",
      };
      aliases["unused-alias"] = { harness: "fake", model: "fake-unused" };
      runtime.configs.process.boundary.tester = {
        prompt: "tester",
        alias: "tester-off",
      };
      const implement =
        runtime.configs.process.flows["implement-review"]!.steps[0]!;
      implement.escalation = { afterLaunches: 2, alias: "implementer-esc" };
      runtime.configs.process.flows["inactive-flow"] = {
        steps: [
          {
            id: "implement",
            prompt: "implementer",
            alias: "inactive-primary",
            alternates: ["inactive-alt"],
            escalation: { afterLaunches: 2, alias: "inactive-esc" },
          },
        ],
      };
      await retryPreflightAuthProbes(runtime, [
        transientWarning("tester-off", "fake-tester-off"),
        transientWarning("inactive-primary", "fake-inactive"),
        transientWarning("inactive-alt", "fake-inactive-alt"),
        transientWarning("inactive-esc", "fake-inactive-esc"),
        transientWarning("unused-alias", "fake-unused"),
        transientWarning("implementer", "fake-impl"),
        transientWarning("implementer-b", "fake-impl-b"),
        transientWarning("implementer-esc", "fake-esc"),
        transientWarning("implementer-fallback", "fake-fallback"),
      ]);
      for (const model of activeModels) {
        expect(authCalls[model]).toBe(2);
      }
      for (const model of [
        "fake-tester-off",
        "fake-inactive",
        "fake-inactive-alt",
        "fake-inactive-esc",
        "fake-unused",
      ]) {
        expect(authCalls[model]).toBeUndefined();
      }
      expect(sleeps).toEqual([20, 40, 20, 40, 20, 40, 20, 40]);
      expect(infraCalls).toBe(0);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      cleanupFlowRepo(repo);
    }
  });
});
