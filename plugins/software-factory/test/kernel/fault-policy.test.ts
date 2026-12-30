import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { logger } from "../../src/core/logger.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { countOutcomeRepairs } from "../../src/harness/usage.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import {
  isFaultDown,
  setupFaultTarget,
} from "../../src/kernel/fault-policy.js";
import { infraPath } from "../../src/kernel/infra.js";
import { noBound } from "../helpers/consult-bound.js";
import { makeTmp } from "../helpers/tmp.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  type FlowRepoOptions,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function writeInfraIncident(
  goalDir: string,
  incident: Record<string, unknown>,
): void {
  fs.writeFileSync(
    infraPath(goalDir),
    yaml.stringify({ gates: [], incident }),
    "utf8",
  );
}

const TWO_LEG_ALIASES: FlowRepoOptions["aliases"] = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  digest: { harness: "fake", model: "fake-digest" },
  implementer: {
    harness: "fake",
    model: "fake-empty",
    fallbacks: [{ model: "fake-good" }],
  },
  researcher: { harness: "fake", model: "fake-research" },
  reviewer: { harness: "fake", model: "fake-review" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

describe("fault policy end-to-end", () => {
  it("merges a task whose setup fails twice and then succeeds with growing pauses and zero turns charged", async () => {
    const dir = makeTmp("fault-policy-setup-");
    const counter = path.join(dir, "attempts.txt");
    const setupCmd = `n=$(cat ${shellQuote(counter)} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${shellQuote(counter)}; [ "$n" -ge 3 ]`;
    const { repo, goal } = setupFlowRepo({
      setup: [setupCmd],
      limits: { infraRetrySeconds: 0.01 },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "ok\n", "utf8");
          ctx.writeOutcome({
            ending: { ending: "integrate" },
            summary: "implemented alpha",
            changeSummary: "add alpha.txt",
            concerns: [],
            forward: [],
          });
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "alpha", step: "implement" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome({
            ending: { ending: "integrate" },
            summary: "approved",
            verdict: "approve",
            changeSummary: "add alpha.txt",
            concerns: [],
            forward: [],
          });
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "alpha", step: "review" }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(
        runtime,
        task("alpha", { flow: "just-implement", scope: ["alpha.txt"] }),
      );
      const sleeps: number[] = [];
      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(result.reason).toBe("boundary");
      expect(sleeps).toEqual([10, 20]);
      const records = await runtime.store.listRecords();
      const setupRecords = records.filter(
        (r) => r.slug === "alpha" && r.step === "setup",
      );
      expect(setupRecords).toHaveLength(2);
      expect(setupRecords.every((r) => r.ok === false)).toBe(true);
      expect(records.some((r) => r.slug === "alpha" && r.step === "park")).toBe(
        false,
      );
      expect(
        harness.calls.some((call) => fakeTurnIdentity(call).step === "infra"),
      ).toBe(false);
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.alpha!.status).toBe("merged");
      // Only the single delivered implement turn counts; failed setups charge nothing.
      expect(state.tasks.alpha!.turns).toBe(1);
    } finally {
      cleanupFlowRepo(repo);
      removeTreeSync(dir);
    }
  });

  it("calls the infra agent once after three identical setup faults and marks setup down with one operator message", async () => {
    const { repo, goalDir, goal } = setupFlowRepo({
      setup: ["echo boom >&2; exit 1"],
      limits: { infraRetrySeconds: 0.01 },
    });
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      let infraCalls = 0;
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          infraCalls += 1;
          writeInfraIncident(goalDir, {
            verdict: "infra",
            handling: "escalate",
          });
          ctx.writeOutcome(outcome({ summary: "no automatic fix available" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "infra" }), fallback: true },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("alpha", { flow: "just-implement" }));
      await writeTask(runtime, task("beta", { flow: "just-implement" }));
      const sleeps: number[] = [];
      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(result.reason).toBe("infra");
      expect(infraCalls).toBe(1);
      expect(isFaultDown(runtime, "setup", setupFaultTarget(runtime))).toBe(
        true,
      );
      expect(
        warn.mock.calls.filter(([msg]) => String(msg).includes("marked setup")),
      ).toHaveLength(1);
      const records = await runtime.store.listRecords();
      expect(records.some((r) => r.step === "park")).toBe(false);
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.alpha!.turns).toBe(0);
      expect(state.tasks.beta!.turns).toBe(0);
    } finally {
      warn.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("holds concurrent setup failures during an in-flight consult and re-dispatches all of them after infra+retry", async () => {
    const dir = makeTmp("fault-policy-concurrent-");
    const log = path.join(dir, "attempts.log");
    const flag = path.join(dir, "fixed.flag");
    const setupCmd = `echo x >> ${shellQuote(log)}; [ -f ${shellQuote(flag)} ]`;
    const { repo, goalDir, goal } = setupFlowRepo({
      setup: [setupCmd],
      semaphores: [{ name: "overall", max: 4 }],
      limits: { overallSemaphore: "overall", infraRetrySeconds: 0.01 },
    });
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      let infraCalls = 0;
      let sawWaitDuringConsult = false;
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        async (req, ctx) => {
          infraCalls += 1;
          // flow-step.ts dispose() releases script/agentGate without notifying
          // slotWake (since ac3c70f7f), so sibling setup retries do not enter
          // settleSetupFault until this consult returns; observe that the fault
          // is held open while the consult is in flight.
          sawWaitDuringConsult =
            !isFaultDown(runtime, "setup", setupFaultTarget(runtime)) &&
            warn.mock.calls.filter(([msg]) =>
              String(msg).includes("marked setup"),
            ).length === 0;
          fs.writeFileSync(flag, "fixed\n", "utf8");
          writeInfraIncident(goalDir, {
            verdict: "infra",
            handling: "retry",
          });
          ctx.writeOutcome(outcome({ summary: "fixed setup" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "infra" }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          const slug = fakeTurnIdentity(req).slug ?? "unknown";
          fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), "ok\n", "utf8");
          ctx.writeOutcome({
            ending: { ending: "integrate" },
            summary: `implemented ${slug}`,
            changeSummary: `add ${slug}.txt`,
            concerns: [],
            forward: [],
          });
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          const slug = fakeTurnIdentity(req).slug ?? "unknown";
          ctx.writeOutcome({
            ending: { ending: "integrate" },
            summary: "approved",
            verdict: "approve",
            changeSummary: `add ${slug}.txt`,
            concerns: [],
            forward: [],
          });
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "review" }), fallback: true },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const slugs = ["alpha", "beta", "gamma", "delta"];
      for (const slug of slugs) {
        await writeTask(
          runtime,
          task(slug, { flow: "just-implement", scope: [`${slug}.txt`] }),
        );
      }
      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        sleep: async () => {},
      });
      expect(infraCalls).toBe(1);
      expect(sawWaitDuringConsult).toBe(true);
      expect(result.reason).toBe("boundary");
      expect(
        warn.mock.calls.filter(([msg]) => String(msg).includes("marked setup")),
      ).toHaveLength(0);
      const records = await runtime.store.listRecords();
      expect(records.some((r) => r.step === "park")).toBe(false);
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      for (const slug of slugs) {
        expect(state.tasks[slug]!.status).toBe("merged");
        expect(state.tasks[slug]!.turns).toBe(1);
      }
    } finally {
      warn.mockRestore();
      cleanupFlowRepo(repo);
      removeTreeSync(dir);
    }
  });

  it("replaces a leg that delivers nothing on several tasks and charges none of those tasks", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: TWO_LEG_ALIASES,
      limits: { infraRetrySeconds: 3600 },
    });
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const harness = new FakeHarness({ id: "fake" });
      const callsBySlug = new Map<string, string[]>();
      harness.script(
        (req, ctx) => {
          const id = fakeTurnIdentity(req);
          const slug = id.slug ?? "unknown";
          const seen = callsBySlug.get(slug) ?? [];
          seen.push(req.model.id);
          callsBySlug.set(slug, seen);
          if (req.model.id === "fake-empty") {
            return fakeTurnResult(req, { text: "nothing" });
          }
          fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), "ok\n", "utf8");
          ctx.writeOutcome({
            ending: { ending: "integrate" },
            summary: `delivered ${slug}`,
            changeSummary: `add ${slug}.txt`,
            concerns: [],
            forward: [],
          });
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }), fallback: true },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const slugs = ["alpha", "beta", "gamma", "delta"];
      for (const slug of slugs) {
        await writeTask(
          runtime,
          task(slug, {
            flow: "just-implement",
            scope: [`${slug}.txt`],
            // delta runs after the first three tasks replace the empty-delivery leg.
            ...(slug === "delta" ? { deps: ["alpha", "beta", "gamma"] } : {}),
          }),
        );
      }
      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        sleep: async () => {},
      });
      expect(result.reason).toBe("boundary");
      const records = await runtime.store.listRecords();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      for (const slug of slugs) {
        expect(state.tasks[slug]!.status).toBe("merged");
        // No extra turn charged for the empty-delivery leg's retries.
        expect(state.tasks[slug]!.turns).toBe(1);
        const impl = records.find(
          (r) => r.slug === slug && r.step === "implement",
        );
        expect(countOutcomeRepairs(impl?.attempts)).toBe(0);
      }
      expect(isFaultDown(runtime, "turn", "fake\u0000fake-empty\u0000")).toBe(
        true,
      );
      // Once three tasks saw empty delivery on fake-empty, delta skips it entirely.
      expect(callsBySlug.get("delta")).toEqual(["fake-good"]);
      expect(
        warn.mock.calls.filter(([msg]) =>
          String(msg).includes("replaced by next leg"),
        ),
      ).toHaveLength(1);
    } finally {
      warn.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("bounds total infra waiting per launch to limits.infraWaitSeconds", async () => {
    const { repo, goal } = setupFlowRepo({
      setup: ["exit 1"],
      limits: { infraRetrySeconds: 1, infraWaitSeconds: 1.5 },
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      await writeTask(runtime, task("alpha", { flow: "just-implement" }));
      const sleeps: number[] = [];
      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(result.reason).toBe("infra");
      expect(result.cause?.detail).toContain(
        "launch infra-wait limit 1.5s reached",
      );
      expect(sleeps).toEqual([1_000, 500]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
