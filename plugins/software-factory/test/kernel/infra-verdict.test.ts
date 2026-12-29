import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { validateFile } from "../../src/cli/commands/validate.js";
import { logger } from "../../src/core/logger.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { runFront } from "../../src/kernel/front.js";
import { infraPath, readInfra } from "../../src/kernel/infra.js";
import type { KernelRuntime, State } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { makeTmp } from "../helpers/tmp.js";
import { task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { fakeSession, scriptBiggerFront } from "./infra-turn-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

const INFRA_INGESTION = {
  ingestion: [
    { id: "branch" },
    { id: "front" },
    { id: "infra", prompt: "infra", alias: "pm" },
  ],
};

function makeTmpDir(prefix: string): string {
  return makeTmp(prefix);
}

async function emptyState(runtime: KernelRuntime): Promise<State> {
  return derive([], [], runtime.configs.process.flows);
}

function writeInfraYaml(
  goalDir: string,
  incident: Record<string, unknown>,
  gates: unknown[] = [],
): void {
  fs.writeFileSync(
    infraPath(goalDir),
    yaml.stringify({ gates, incident }),
    "utf8",
  );
}

function scriptSimpleImplement(harness: FakeHarness, fileName = "a.txt"): void {
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, fileName), "v1\n", "utf8");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "implemented",
          changeSummary: `add ${fileName}`,
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "implement" }) },
  );
}

async function setupIngestedInfra(opts: {
  gates: { id: string; command: string; timeoutSec?: number }[];
  sessionId: string;
  caps?: { resume: boolean };
}) {
  const { repo, goalDir, goal } = setupFlowRepo({
    process: INFRA_INGESTION,
    classYaml: null,
    gates: opts.gates,
  });
  const harness = new FakeHarness({
    id: "fake",
    ...(opts.caps ? { caps: opts.caps } : {}),
  });
  scriptBiggerFront(harness, goalDir);
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(
        infraPath(goalDir),
        yaml.stringify({
          gates: [
            {
              name: opts.gates[0]!.id,
              command: opts.gates[0]!.command,
              tier: "fast",
              status: "green",
            },
          ],
        }),
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "discovered gates" }));
      return fakeTurnResult(req, {
        session: fakeSession(opts.sessionId, req),
      });
    },
    { when: whenTurn({ step: "infra" }) },
  );
  const infraAsks: string[] = [];
  harness.script(
    (req, ctx) => {
      // The agent-visible ask is the instruction plus its context map; the map file exists only during the turn, so capture it here.
      infraAsks.push(promptWithFolder(req));
      writeInfraYaml(goalDir, {
        verdict: "infra",
        handling: "stop",
        fix: {
          layer: "repo",
          path: ".factory/repo.yaml",
          summary: "gate timed out twice",
        },
      });
      ctx.writeOutcome(outcome({ summary: "incident is infra" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "infra" }) },
  );
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  expect(
    (
      await runFront(runtime, {
        iteration: 1,
        state: await emptyState(runtime),
      })
    ).action,
  ).toBe("boundary");
  return { repo, goalDir, harness, runtime, infraAsks };
}

function testResumableTimeout() {
  it("routes a gate timing out twice to one resumable ingestion infra turn with incident verdict", async () => {
    const { repo, goalDir, harness, runtime, infraAsks } =
      await setupIngestedInfra({
        gates: [{ id: "hang", command: "sleep 10", timeoutSec: 0.2 }],
        sessionId: "ingest-infra-sess",
      });
    try {
      runtime.sleep = async () => {};
      scriptSimpleImplement(harness);
      await writeTask(
        runtime,
        task("a", { flow: "just-implement", scope: ["a.txt"] }),
      );
      expect(
        (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
      ).toBe("infra");
      expect(
        (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
      ).toBe("infra");
      expect(
        (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
      ).toBe("infra");
      const infraCalls = harness.calls.filter(
        (c) => fakeTurnIdentity(c).step === "infra",
      );
      expect(infraCalls).toHaveLength(2);
      expect(infraCalls[1]!.session?.id).toBe("ingest-infra-sess");
      const resumedAsk = infraAsks.at(-1)!;
      expect(resumedAsk).toContain("hang");
      // Only the incident turn is sent the incident ask.
      expect(resumedAsk).toContain(
        runtime.prompts.render("infra-incident").trim(),
      );
      expect(infraCalls[0]!.prompt).not.toContain(
        runtime.prompts.render("infra-incident").trim(),
      );
      expect(resumedAsk).toContain("(timed out, again when run alone");
      expect(resumedAsk).toContain("first run: timed out after 0.2s");
      expect(resumedAsk).toMatch(
        /host load [\d.]+->[\d.]+; gates running \d+->\d+/,
      );
      expect(resumedAsk).toContain("status: green");
      expect(readInfra(goalDir)?.incident).toEqual({
        verdict: "infra",
        handling: "stop",
        fix: {
          layer: "repo",
          path: ".factory/repo.yaml",
          summary: "gate timed out twice",
        },
      });
      expect((await validateFile(infraPath(goalDir))).findings).toEqual([]);
      expect(
        (await runtime.store.listRecords()).filter((r) => r.step === "park"),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function testFreshWhenUnrecorded() {
  it("starts a fresh infra turn on the infra step prompt and resolved role when no ingestion session was recorded", async () => {
    const freshAsks: string[] = [];
    await runDispatchScenario({
      repo: {
        gates: [{ id: "hang", command: "sleep 10", timeoutSec: 0.2 }],
        process: {
          ingestion: [
            { id: "branch" },
            { id: "front" },
            {
              id: "infra",
              prompt: "infra-custom",
              role: "reviewer",
              alias: "architect",
            },
          ],
        },
      },
      tasks: [task("a", { flow: "just-implement", scope: ["a.txt"] })],
      script: (harness, { repo, goalDir }) => {
        fs.mkdirSync(
          path.join(repo.dir, ".factory", "prompts", "top", "initial"),
          {
            recursive: true,
          },
        );
        fs.writeFileSync(
          path.join(
            repo.dir,
            ".factory",
            "prompts",
            "top",
            "initial",
            "infra-custom.md",
          ),
          "Custom infra for {{incident_evidence}}\nCurrent:\n{{current_infra}}\nPath: {{infra_path}}\n",
          "utf8",
        );
        repo.commit("custom infra prompt");
        scriptSimpleImplement(harness);
        harness.script(
          (req, ctx) => {
            freshAsks.push(promptWithFolder(req));
            writeInfraYaml(goalDir, {
              verdict: "infra",
              handling: "escalate",
            });
            ctx.writeOutcome(outcome({ summary: "fresh infra turn done" }));
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "infra" }) },
        );
      },
      assert: async ({ dispatch, goalDir, harness, runtime }) => {
        expect(dispatch.reason).toBe("infra");
        runtime.sleep = async () => {};
        expect(
          (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
        ).toBe("infra");
        expect(
          (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
        ).toBe("infra");
        const infraCalls = harness.calls.filter(
          (c) => fakeTurnIdentity(c).step === "infra",
        );
        expect(infraCalls).toHaveLength(1);
        expect(infraCalls[0]!.session).toBeUndefined();
        expect(infraCalls[0]!.model.id).toBe("fake-review");
        const freshAsk = freshAsks[0]!;
        expect(freshAsk).toContain("Custom infra for");
        expect(freshAsk).toContain("(timed out, again when run alone");
        expect(readInfra(goalDir)?.incident).toEqual({
          verdict: "infra",
          handling: "escalate",
        });
      },
    });
  });
}

function testFreshOnUnportableSession() {
  it("starts fresh when the harness cannot resume", async () => {
    const noResume = await setupIngestedInfra({
      gates: [{ id: "hang", command: "sleep 10", timeoutSec: 0.2 }],
      sessionId: "ingest-no-resume",
      caps: { resume: false },
    });
    try {
      noResume.runtime.sleep = async () => {};
      scriptSimpleImplement(noResume.harness);
      await writeTask(
        noResume.runtime,
        task("a", { flow: "just-implement", scope: ["a.txt"] }),
      );
      expect(
        (await runDispatch(noResume.runtime, { ...noBound, iteration: 1 }))
          .reason,
      ).toBe("infra");
      expect(
        (await runDispatch(noResume.runtime, { ...noBound, iteration: 1 }))
          .reason,
      ).toBe("infra");
      expect(
        (await runDispatch(noResume.runtime, { ...noBound, iteration: 1 }))
          .reason,
      ).toBe("infra");
      const calls = noResume.harness.calls.filter(
        (c) => fakeTurnIdentity(c).step === "infra",
      );
      expect(calls).toHaveLength(2);
      expect(calls[1]!.session).toBeUndefined();
    } finally {
      cleanupFlowRepo(noResume.repo);
    }
  });
}

function scriptLostResumeInfra(
  harness: FakeHarness,
  goalDir: string,
): () => number {
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(infraPath(goalDir), "gates: []\n", "utf8");
      ctx.writeOutcome(outcome({ summary: "discovered gates" }));
      return fakeTurnResult(req, {
        session: fakeSession("ingest-stale-sess", req),
      });
    },
    { when: whenTurn({ step: "infra" }) },
  );
  let attempts = 0;
  harness.script(
    (req, ctx) => {
      attempts += 1;
      if (req.session) {
        return fakeTurnResult(req, {
          stop: { kind: "infra", cause: "crash", details: "session gone" },
        });
      }
      writeInfraYaml(goalDir, { verdict: "infra", handling: "retry" });
      ctx.writeOutcome(outcome({ summary: "recovered fresh" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "infra" }), fallback: true },
  );
  return () => attempts;
}

function testLostResumeRetry() {
  it("retries fresh if resuming the recorded infra session stops as lost-resume", async () => {
    const { repo, goalDir, goal } = setupFlowRepo({
      process: INFRA_INGESTION,
      classYaml: null,
      gates: [{ id: "broken", command: "exit 126" }],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptBiggerFront(harness, goalDir);
      const attempts = scriptLostResumeInfra(harness, goalDir);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await runFront(runtime, {
        iteration: 1,
        state: await emptyState(runtime),
      });
      runtime.sleep = async () => {};
      scriptSimpleImplement(harness);
      await writeTask(
        runtime,
        task("a", { flow: "just-implement", scope: ["a.txt"] }),
      );
      expect(
        (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
      ).toBe("infra");
      expect(
        (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
      ).toBe("infra");
      expect(
        (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
      ).toBe("infra");
      expect(attempts()).toBe(2);
      const calls = harness.calls.filter(
        (c) => fakeTurnIdentity(c).step === "infra",
      );
      expect(calls[1]!.session?.id).toBe("ingest-stale-sess");
      expect(calls[2]!.session).toBeUndefined();
      expect(readInfra(goalDir)?.incident).toEqual({
        verdict: "infra",
        handling: "retry",
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function testSingleTimeoutFlake() {
  it("clears a gate that passes alone after a timeout with no infra turn or flake record", async () => {
    const probeDir = makeTmpDir("factory-to-once-");
    const once = path.join(probeDir, "once");
    const cmd = `if [ ! -f ${shellQuote(once)} ]; then touch ${shellQuote(once)}; sleep 60; fi; exit 0`;
    try {
      await runDispatchScenario({
        repo: {
          // Timeout scaled to spawn latency (~1.3 s idle, ~10 s loaded): the passing run alone must finish spawning inside the gate timeout, and the first run's sleep must outlast it.
          gates: [{ id: "hang-once", command: cmd, timeoutSec: 45 }],
        },
        tasks: [task("a", { flow: "just-implement", scope: ["a.txt"] })],
        script: (harness) => {
          scriptSimpleImplement(harness);
        },
        assert: ({ harness, records, state }) => {
          expect(
            harness.calls.filter((c) => fakeTurnIdentity(c).step === "infra"),
          ).toHaveLength(0);
          expect(records.filter((r) => r.step === "gate-flake")).toHaveLength(
            0,
          );
          expect(records.filter((r) => r.step === "park")).toHaveLength(0);
          expect(
            records.find((r) => r.step === "checks")?.checks?.[0]?.summary,
          ).toContain("host-load note: passed alone after timed out");
          expect(state.tasks.a!.status).toBe("merged");
        },
      });
    } finally {
      fs.rmSync(probeDir, { recursive: true, force: true });
    }
  });
}

function testRelaunchGateFaultStreak() {
  it("persists a task gate timeout streak across relaunches: third fault consults once and marks down once", async () => {
    const { repo, harness, runtime } = await setupIngestedInfra({
      gates: [{ id: "hang", command: "sleep 10", timeoutSec: 0.2 }],
      sessionId: "relaunch-infra-sess",
    });
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      runtime.sleep = async () => {};
      scriptSimpleImplement(harness);
      await writeTask(
        runtime,
        task("a", { flow: "just-implement", scope: ["a.txt"] }),
      );
      const infraCalls = () =>
        harness.calls.filter((call) => fakeTurnIdentity(call).step === "infra")
          .length;
      const downWarnings = () =>
        warn.mock.calls.filter(([message]) =>
          String(message).includes('marked gate "hang" down'),
        ).length;
      const infraBefore = infraCalls();
      const relaunch = async () => {
        const next = await makeRuntime(repo, "demo", { fake: harness });
        next.sleep = async () => {};
        return next;
      };
      expect(
        (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
      ).toBe("infra");
      expect(infraCalls()).toBe(infraBefore);
      expect(downWarnings()).toBe(0);
      expect(
        (await runDispatch(await relaunch(), { ...noBound, iteration: 1 }))
          .reason,
      ).toBe("infra");
      expect(infraCalls()).toBe(infraBefore);
      expect(downWarnings()).toBe(0);
      expect(
        (await runDispatch(await relaunch(), { ...noBound, iteration: 1 }))
          .reason,
      ).toBe("infra");
      expect(infraCalls()).toBe(infraBefore + 1);
      expect(downWarnings()).toBe(1);
      expect(
        (await runDispatch(await relaunch(), { ...noBound, iteration: 1 }))
          .reason,
      ).toBe("infra");
      expect(infraCalls()).toBe(infraBefore + 1);
      expect(downWarnings()).toBe(1);
    } finally {
      warn.mockRestore();
      cleanupFlowRepo(repo);
    }
  });
}
describe("infra verdict session & timeout routing", () => {
  testResumableTimeout();
  testRelaunchGateFaultStreak();
  testFreshWhenUnrecorded();
  testFreshOnUnportableSession();
  testLostResumeRetry();
  testSingleTimeoutFlake();
});
