import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnIdentity } from "../../src/harness/fake/index.js";
import { forwardedConcerns } from "../../src/kernel/context-pack/misc.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { noBound } from "../helpers/consult-bound.js";
import { makeTmp } from "../helpers/tmp.js";
import { deriveState, task } from "./helpers.js";
import {
  ALIASES,
  grepChecks,
  incidentState,
  infraCalls,
  repoGate,
  scriptImplement,
  scriptInfra,
  TEST_TIMEOUT_MS,
} from "./infra-handling-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";

function testStop(): void {
  it(
    "stop ends the launch and records the incident",
    async () => {
      await runDispatchScenario({
        repo: { gates: [{ id: "broken", command: "exit 126" }] },
        tasks: [task("a", { flow: "just-implement" })],
        script: (harness, { goalDir }) => {
          scriptImplement(harness);
          scriptInfra(harness, goalDir, { verdict: "infra", handling: "stop" });
        },
        assert: async ({ dispatch, harness, runtime }) => {
          expect(dispatch.reason).toBe("infra");
          expect((await deriveState(runtime)).tasks.a!.status).not.toBe(
            "merged",
          );
          expect(infraCalls(harness)).toBe(1);
          const state = await incidentState(runtime.paths.recordsDir);
          expect(state.incidents).toHaveLength(1);
          expect(state.incidents[0]).toMatchObject({
            handling: "stop",
            source: "checks",
            gates: ["broken"],
            cause: "crash",
          });
          expect(state.incidents[0]?.slug).toBeUndefined();
          expect(state.advisoryGates.size).toBe(0);
        },
      });
    },
    TEST_TIMEOUT_MS,
  );
}

function testRetry(): void {
  it(
    "retry re-reads the fixed config and passes the failing gate once",
    async () => {
      await runDispatchScenario({
        repo: { gates: [{ id: "broken", command: "exit 126" }] },
        tasks: [task("a", { flow: "just-implement" })],
        script: (harness, { goalDir }) => {
          scriptImplement(harness);
          scriptInfra(
            harness,
            goalDir,
            {
              verdict: "infra",
              handling: "retry",
              fix: {
                layer: "repo",
                path: ".factory/repo.yaml",
                summary: "the gate command was broken",
              },
            },
            (cwd) => repoGate(cwd, "broken", "exit 0"),
          );
        },
        assert: async ({ dispatch, harness, runtime, records }) => {
          expect(dispatch.reason).not.toBe("infra");
          expect((await deriveState(runtime)).tasks.a!.status).toBe("merged");
          expect(infraCalls(harness)).toBe(1);
          expect(runtime.configs.repo.gates[0]?.command).toBe("exit 0");
          expect(grepChecks(records, "a")?.ok).toBe(true);
          expect(grepChecks(records, "a")?.checks?.[0]?.ok).toBe(true);
          const state = await incidentState(runtime.paths.recordsDir);
          expect(state.incidents[0]?.handling).toBe("retry");
        },
      });
    },
    TEST_TIMEOUT_MS,
  );
}

function testIgnore(): void {
  it(
    "ignore keeps the gate advisory for the rest of the goal across launches",
    async () => {
      const { repo, goalDir, goal } = setupFlowRepo({
        gates: [{ id: "broken", command: "exit 126" }],
      });
      try {
        const first = new FakeHarness({ id: "fake" });
        scriptImplement(first);
        scriptInfra(first, goalDir, { verdict: "infra", handling: "ignore" });
        const run1 = await makeRuntime(repo, goal, { fake: first });
        await writeTask(run1, task("a", { flow: "just-implement" }));

        const result = await runDispatch(run1, { ...noBound, iteration: 1 });

        expect(result.reason).not.toBe("infra");
        expect((await deriveState(run1)).tasks.a!.status).toBe("merged");
        expect(infraCalls(first)).toBe(1);
        expect(
          (await incidentState(run1.paths.recordsDir)).advisoryGates,
        ).toEqual(new Set(["broken"]));

        // A relaunch reads the goal state: no new incident, the gate is advisory.
        const second = new FakeHarness({ id: "fake" });
        scriptImplement(second);
        const run2 = await makeRuntime(repo, goal, { fake: second });
        await writeTask(run2, task("b", { flow: "just-implement" }));
        await runDispatch(run2, { ...noBound, iteration: 2 });

        expect((await deriveState(run2)).tasks.b!.status).toBe("merged");
        expect(infraCalls(second)).toBe(0);
        const records = await run2.store.listRecords();
        const check = grepChecks(records, "b")?.checks?.find(
          (entry) => entry.name === "broken",
        );
        expect(check?.ok).toBe(false);
        expect(check?.advisory).toBe(true);
      } finally {
        cleanupFlowRepo(repo);
      }
    },
    TEST_TIMEOUT_MS,
  );
}

function testFallback(): void {
  it(
    "fallback latches the fix step's primary leg and runs the fix on its fallback",
    async () => {
      const models: string[] = [];
      await runDispatchScenario({
        repo: {
          gates: [{ id: "broken", command: "test -f fixed.txt || exit 126" }],
          aliases: ALIASES,
          limits: { infraRetrySeconds: 86_400 },
        },
        tasks: [task("a", { flow: "just-implement" })],
        script: (harness, { goalDir }) => {
          scriptImplement(harness, (call, cwd, _slug, model) => {
            models.push(model);
            if (call >= 2)
              fs.writeFileSync(path.join(cwd, "fixed.txt"), "ok\n");
          });
          scriptInfra(harness, goalDir, {
            verdict: "infra",
            handling: "fallback",
          });
        },
        assert: async ({ dispatch, harness, runtime }) => {
          expect(dispatch.reason).not.toBe("infra");
          expect((await deriveState(runtime)).tasks.a!.status).toBe("merged");
          expect(infraCalls(harness)).toBe(1);
          expect(models).toEqual(["fake-impl", "fake-impl-b"]);
          expect(runtime.failedTiers?.size).toBe(1);
          expect(
            resolveTurn(runtime, "implementer", "implementer").model.id,
          ).toBe("fake-impl-b");
          expect(
            (await incidentState(runtime.paths.recordsDir)).incidents[0],
          ).toMatchObject({ handling: "fallback" });
        },
      });
    },
    TEST_TIMEOUT_MS,
  );
}

function testFallbackOnRole(): void {
  it(
    "fallback runs the fix on the fix step's resolved role alias",
    async () => {
      const models: string[] = [];
      await runDispatchScenario({
        repo: {
          gates: [{ id: "broken", command: "test -f fixed.txt || exit 126" }],
          limits: { infraRetrySeconds: 86_400 },
          aliases: {
            ...ALIASES,
            reviewer: {
              harness: "fake",
              model: "fake-review",
              fallbacks: [{ model: "fake-review-b" }],
            },
          },
          process: {
            flows: {
              "just-implement": {
                steps: [
                  {
                    id: "implement",
                    prompt: "implementer",
                    role: "reviewer",
                    alias: "implementer",
                    schema: "implement",
                    alternates: ["implementer-b"],
                    unfinishedPrompt: "unfinished-turn",
                  },
                  {
                    id: "resolve",
                    prompt: "steward",
                    role: "steward",
                    alias: "steward",
                  },
                ],
              },
            },
          },
        },
        tasks: [task("a", { flow: "just-implement" })],
        script: (harness, { goalDir }) => {
          scriptImplement(harness, (call, cwd, _slug, model) => {
            models.push(model);
            if (call >= 2)
              fs.writeFileSync(path.join(cwd, "fixed.txt"), "ok\n");
          });
          scriptInfra(harness, goalDir, {
            verdict: "infra",
            handling: "fallback",
          });
        },
        assert: async ({ dispatch, runtime }) => {
          expect(dispatch.reason).not.toBe("infra");
          expect((await deriveState(runtime)).tasks.a!.status).toBe("merged");
          expect(models).toEqual(["fake-review", "fake-review-b"]);
        },
      });
    },
    TEST_TIMEOUT_MS,
  );
}

function testStopTaskTypes(): void {
  it(
    "stop-task-types blocks only the named type on the next launch",
    async () => {
      const { repo, goalDir, goal } = setupFlowRepo({
        gates: [{ id: "broken", command: "test ! -f a.txt || exit 126" }],
        process: {
          taskTypes: {
            slow: {
              flow: "just-implement",
              kind: "development",
              schema: "outcome",
              group: "delivery",
              useWhen: "test-only type that the infra verdict stops",
            },
          },
        },
      });
      try {
        const first = new FakeHarness({ id: "fake" });
        scriptImplement(first);
        scriptInfra(first, goalDir, {
          verdict: "infra",
          handling: "stop-task-types",
          taskTypes: ["slow"],
        });
        const run1 = await makeRuntime(repo, goal, { fake: first });
        await writeTask(run1, task("a", { type: "slow" }));

        expect(
          (await runDispatch(run1, { ...noBound, iteration: 1 })).reason,
        ).toBe("infra");
        expect(
          (await incidentState(run1.paths.recordsDir)).blockedTaskTypes,
        ).toEqual(new Set(["slow"]));

        const second = new FakeHarness({ id: "fake" });
        scriptImplement(second);
        const run2 = await makeRuntime(repo, goal, { fake: second });
        await writeTask(run2, task("b", { type: "trivial" }));
        await runDispatch(run2, { ...noBound, iteration: 2 });

        const state = await deriveState(run2);
        expect(state.tasks.b!.status).toBe("merged");
        expect(state.tasks.a!.status).not.toBe("merged");
        const started = second.calls.map((call) => fakeTurnIdentity(call).slug);
        expect(started).not.toContain("a");
        expect(started).toContain("b");
      } finally {
        cleanupFlowRepo(repo);
      }
    },
    TEST_TIMEOUT_MS,
  );
}

function testEscalate(): void {
  it(
    "escalate forwards an architect concern and stops",
    async () => {
      await runDispatchScenario({
        repo: { gates: [{ id: "broken", command: "exit 126" }] },
        tasks: [task("a", { flow: "just-implement" })],
        script: (harness, { goalDir }) => {
          scriptImplement(harness);
          scriptInfra(harness, goalDir, {
            verdict: "infra",
            handling: "escalate",
          });
        },
        assert: ({ dispatch, records }) => {
          expect(dispatch.reason).toBe("infra");

          const escalated = records.filter(
            (record) => record.step === "infra" && record.actor === "script",
          );
          expect(escalated).toHaveLength(1);
          expect(escalated[0]?.outcome?.concerns[0]).toMatchObject({
            kind: "risk",
            calibration: "architect",
          });
          expect(
            forwardedConcerns(records).some((concern) =>
              concern.text.includes("infra incident"),
            ),
          ).toBe(true);
        },
      });
    },
    TEST_TIMEOUT_MS,
  );
}

function testRepeatEscalates(): void {
  it(
    "the same incident twice escalates instead of running its handling again",
    async () => {
      const counter = path.join(makeTmp("factory-infra-repeat-"), "runs");
      const command = `printf x >> '${counter}'; exit 126`;
      const { repo, goalDir, goal } = setupFlowRepo({
        gates: [{ id: "broken", command }],
      });
      const runs = () =>
        fs.existsSync(counter) ? fs.readFileSync(counter, "utf8").length : 0;
      try {
        const first = new FakeHarness({ id: "fake" });
        scriptImplement(first);
        scriptInfra(first, goalDir, { verdict: "infra", handling: "retry" });
        const run1 = await makeRuntime(repo, goal, { fake: first });
        await writeTask(run1, task("a", { flow: "just-implement" }));
        expect(
          (await runDispatch(run1, { ...noBound, iteration: 1 })).reason,
        ).toBe("infra");
        // One red run plus the one retry the verdict buys, each repeated alone.
        expect(runs()).toBe(4);

        const second = new FakeHarness({ id: "fake" });
        scriptImplement(second);
        scriptInfra(second, goalDir, { verdict: "infra", handling: "retry" });
        const run2 = await makeRuntime(repo, goal, { fake: second });
        expect(
          (await runDispatch(run2, { ...noBound, iteration: 2 })).reason,
        ).toBe("infra");
        // The repeated incident escalates: one red run and its run alone, no second retry.
        expect(runs()).toBe(6);
        const state = await incidentState(run2.paths.recordsDir);
        expect(state.incidents).toHaveLength(1);
        expect(state.incidents[0]?.handling).toBe("escalate");
        const records = await run2.store.listRecords();
        expect(
          records.filter(
            (record) => record.step === "infra" && record.actor === "script",
          ),
        ).toHaveLength(1);
      } finally {
        cleanupFlowRepo(repo);
        fs.rmSync(path.dirname(counter), { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
}

describe("infra handling values", () => {
  testStop();
  testRetry();
  testIgnore();
  testFallback();
  testFallbackOnRole();
  testStopTaskTypes();
  testEscalate();
  testRepeatEscalates();
});
