import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import yaml from "yaml";
import type { CheckResult } from "../../src/core/checks/types.js";
import { logger } from "../../src/core/logger.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { infraPath } from "../../src/kernel/infra.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  adjudicateGateChecks as adjudicate,
  timedOutCheck,
} from "./gate-fault-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function writeInfraYaml(
  goalDir: string,
  incident: Record<string, unknown>,
): void {
  fs.writeFileSync(
    infraPath(goalDir),
    yaml.stringify({ gates: [], incident }),
    "utf8",
  );
}

function passingCheck(name: string): CheckResult {
  return {
    name,
    ok: true,
    summary: "pass",
    output: "",
    fingerprint: "fp-ok",
  };
}

async function setupAdjudication(incident: Record<string, unknown>) {
  const { repo, goalDir, goal } = setupFlowRepo({
    gates: [{ id: "broken", command: "exit 126" }],
  });
  let turns = 0;
  const harness = new FakeHarness({ id: "fake" });
  harness.script(
    (req, ctx) => {
      turns += 1;
      writeInfraYaml(goalDir, incident);
      ctx.writeOutcome(outcome({ summary: "infra verdict delivered" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "infra" }), fallback: true },
  );
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  return { repo, goalDir, runtime, infraTurns: () => turns };
}

describe("gate fault streak recovery", () => {
  it("resets a multi-gate timeout streak when its gates recover beside another infra-red gate", async () => {
    const { repo, runtime, infraTurns } = await setupAdjudication({
      verdict: "infra",
      handling: "stop",
    });
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    const sleeps: number[] = [];
    runtime.sleep = async (ms) => {
      sleeps.push(ms);
    };
    const alphaBeta = () => [
      timedOutCheck("alpha run", "alpha"),
      timedOutCheck("beta run", "beta"),
    ];
    try {
      const seed0 = await adjudicate(runtime, "seed-0", alphaBeta());
      expect(seed0.infra?.details).toContain("gate fault retry 1/2");
      expect(infraTurns()).toBe(0);
      const seed1 = await adjudicate(runtime, "seed-1", alphaBeta());
      expect(seed1.infra?.details).toContain("gate fault retry 2/2");
      expect(infraTurns()).toBe(0);
      expect(sleeps).toEqual([1_000, 2_000]);

      const recovered = await adjudicate(runtime, "recover", [
        passingCheck("alpha"),
        passingCheck("beta"),
        timedOutCheck("gamma run", "gamma"),
      ]);
      expect(recovered.infra?.details).toContain("gate fault retry 1/2");
      expect(sleeps).toEqual([1_000, 2_000, 1_000]);
      expect(infraTurns()).toBe(0);

      const retry = await adjudicate(runtime, "retry-1", alphaBeta());
      expect(retry.infra?.details).toContain("gate fault retry 1/2");
      expect(infraTurns()).toBe(0);
      const retry2 = await adjudicate(runtime, "retry-2", alphaBeta());
      expect(retry2.infra?.details).toContain("gate fault retry 2/2");
      expect(infraTurns()).toBe(0);
      expect(sleeps).toEqual([1_000, 2_000, 1_000, 1_000, 2_000]);

      const third = await adjudicate(runtime, "third", alphaBeta());
      expect(third.infra).toBeDefined();
      expect(third.incident?.verdict).toBe("infra");
      expect(infraTurns()).toBe(1);
      expect(
        warn.mock.calls.filter(([msg]) =>
          String(msg).includes('marked gate "alpha,beta" down'),
        ),
      ).toHaveLength(1);
    } finally {
      warn.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("clears a passing gate's timeout streak while another gate is infra red", async () => {
    const { repo, runtime, infraTurns } = await setupAdjudication({
      verdict: "infra",
      handling: "stop",
    });
    const sleeps: number[] = [];
    runtime.sleep = async (ms) => {
      sleeps.push(ms);
    };
    try {
      const first = await adjudicate(runtime, "a", [
        timedOutCheck("alpha run", "alpha"),
      ]);
      expect(first.infra?.details).toContain("gate fault retry 1/2");
      expect(infraTurns()).toBe(0);

      const mixed = await adjudicate(runtime, "b", [
        passingCheck("alpha"),
        timedOutCheck("beta run", "beta"),
      ]);
      expect(mixed.infra?.details).toContain("gate fault retry 1/2");
      expect(infraTurns()).toBe(0);

      const betaSecond = await adjudicate(runtime, "c", [
        timedOutCheck("beta run again", "beta"),
      ]);
      expect(betaSecond.infra?.details).toContain("gate fault retry 2/2");
      expect(infraTurns()).toBe(0);

      const alphaAgain = await adjudicate(runtime, "d", [
        timedOutCheck("alpha run again", "alpha"),
      ]);
      expect(alphaAgain.infra?.details).toContain("gate fault retry 1/2");
      expect(sleeps).toEqual([1_000, 1_000, 2_000, 1_000]);
      expect(infraTurns()).toBe(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("clears a persisted gate streak after a green relaunch", async () => {
    const { repo, runtime, infraTurns } = await setupAdjudication({
      verdict: "infra",
      handling: "stop",
    });
    const sleeps: number[] = [];
    runtime.sleep = async (ms) => {
      sleeps.push(ms);
    };
    const relaunched: KernelRuntime = { ...runtime };
    try {
      await adjudicate(runtime, "a", [timedOutCheck("alpha run", "alpha")]);
      await adjudicate(runtime, "b", [timedOutCheck("alpha run", "alpha")]);
      expect(sleeps).toEqual([1_000, 2_000]);
      expect(infraTurns()).toBe(0);

      const green = await adjudicate(relaunched, "green", [
        passingCheck("alpha"),
      ]);
      expect(green.infra).toBeUndefined();

      const nextSleeps: number[] = [];
      relaunched.sleep = async (ms) => {
        nextSleeps.push(ms);
      };
      const retry = await adjudicate(relaunched, "c", [
        timedOutCheck("alpha run", "alpha"),
      ]);
      expect(retry.infra?.details).toContain("gate fault retry 1/2");
      expect(nextSleeps).toEqual([1_000]);
      expect(infraTurns()).toBe(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
