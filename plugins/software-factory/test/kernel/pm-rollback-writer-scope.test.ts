/**
 * PM validation and rollback own only the PM writer's task edits: a task a
 * concurrent kernel writer creates during a PM turn is neither reported as
 * the PM's new task nor removed by a rejected or interrupted rung's rollback,
 * while PM edits of the failed rung are restored byte for byte.
 */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "bun:test";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { openCicdRepair } from "../../src/kernel/cicd-repair.js";
import { postSteer, scanInbox } from "../../src/kernel/mailbox.js";
import { runStallPm, runSteerPm } from "../../src/kernel/pm.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { causeText, deriveState, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { writePlan } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";

const REPAIR = "cicd-repair-1";

/** A goal with two valid tasks and a plan, plus the beta fixture. */
async function setupPmTurnFixture(): Promise<{
  repo: ReturnType<typeof setupFlowRepo>["repo"];
  runtime: KernelRuntime;
  harness: FakeHarness;
  betaBefore: string;
}> {
  const { repo, goal } = setupFlowRepo({});
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(
    repo,
    goal,
    { fake: harness },
    { prepareIntegrationCheckout: false },
  );
  writePlan(runtime);
  await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
  await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
  const betaBefore = fs.readFileSync(
    path.join(runtime.store.tasksDir, "beta.md"),
    "utf8",
  );
  return { repo, runtime, harness, betaBefore };
}

/** The kernel writer's concurrent creation: a repair task the PM never owns. */
async function createConcurrentRepair(runtime: KernelRuntime): Promise<string> {
  const slug = await openCicdRepair(runtime, {
    concernSeq: 4159,
    kind: "failing",
    cause: "flaky identity",
  });
  expect(slug).toBe(REPAIR);
  return (await runtime.store.tasks.texts()).get(slug) ?? "";
}

/** The claimed steer with the given id, scanned from the runtime inbox. */
async function claimedSteer(runtime: KernelRuntime, id: string) {
  const steers = await scanInbox(runtime.store, { settleMs: 0 });
  const steer = steers.find((candidate) => candidate.id === id);
  if (!steer) {
    throw new Error(`claimed steer ${id} not found in inbox`);
  }
  return steer;
}

describe("PM rollback writer scope", () => {
  it("keeps a concurrent kernel repair task when a rejected rung rolls back the PM's edit and new task", async () => {
    const { repo, runtime, harness, betaBefore } = await setupPmTurnFixture();
    try {
      let concurrentText = "";
      let calls = 0;
      harness.script(
        async (req, ctx) => {
          calls += 1;
          if (calls === 1) {
            concurrentText = await createConcurrentRepair(runtime);
            await writeTask(runtime, task("fresh", { source: "concern: 1" }));
            await runtime.store.tasks.writeText(
              "beta",
              `${betaBefore}\nPM edit\n`,
            );
            ctx.writeOutcome(outcome({ summary: "filed a follow-up" }));
          } else {
            ctx.writeOutcome(outcome({ summary: "nothing else to file" }));
          }
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      await runStallPm(runtime, {
        iteration: 1,
        state: await deriveState(runtime),
        slugs: [],
        cwd: runtime.paths.goalCheckout,
      });
      expect(calls).toBe(2);
      const texts = await runtime.store.tasks.texts();
      expect(texts.has("fresh")).toBe(false);
      expect(texts.get("beta")).toBe(betaBefore);
      expect(texts.get(REPAIR)).toBe(concurrentText);
      const rejection = (await runtime.store.listRecords()).find(
        (record) => record.step === "pm-validate" && record.ok === false,
      );
      expect(rejection).toBeDefined();
      const detail = causeText(rejection?.cause);
      expect(detail).toContain("restored: tasks/beta.md, tasks/fresh.md");
      expect(detail).not.toContain(REPAIR);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("keeps a concurrent kernel repair task when an interrupted rung rolls back the PM's edits", async () => {
    const { repo, runtime, harness, betaBefore } = await setupPmTurnFixture();
    try {
      let concurrentText = "";
      harness.script(
        async () => {
          concurrentText = await createConcurrentRepair(runtime);
          await writeTask(runtime, task("fresh", { source: "concern: 1" }));
          await runtime.store.tasks.writeText(
            "beta",
            `${betaBefore}\nPM edit\n`,
          );
          throw new Error("pm boom");
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      await expect(
        runStallPm(runtime, {
          iteration: 1,
          state: await deriveState(runtime),
          slugs: [],
          cwd: runtime.paths.goalCheckout,
        }),
      ).rejects.toThrow("pm boom");
      const texts = await runtime.store.tasks.texts();
      expect(texts.has("fresh")).toBe(false);
      expect(texts.get("beta")).toBe(betaBefore);
      expect(texts.get(REPAIR)).toBe(concurrentText);
      const rejection = (await runtime.store.listRecords()).find(
        (record) => record.step === "pm-validate" && record.ok === false,
      );
      expect(rejection).toBeDefined();
      const detail = causeText(rejection?.cause);
      expect(detail).toContain("interrupted: pm boom");
      expect(detail).toContain("restored: tasks/beta.md, tasks/fresh.md");
      expect(detail).not.toContain(REPAIR);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("steer validation ignores a concurrent kernel repair task and routes the PM's task edit", async () => {
    const { repo, runtime, harness, betaBefore } = await setupPmTurnFixture();
    try {
      await postSteer(runtime.store, "s1", "amend beta");
      let concurrentText = "";
      let calls = 0;
      harness.script(
        async (req, ctx) => {
          calls += 1;
          if (calls === 1) {
            concurrentText = await createConcurrentRepair(runtime);
          }
          await runtime.store.tasks.writeText(
            "beta",
            `${betaBefore}\nPM edit\n`,
          );
          ctx.writeOutcome(
            outcome({
              summary: "amended beta",
              steerRoutes: [
                { steer: "s1", route: "task", answer: "amended beta" },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      const result = await runSteerPm(runtime, {
        iteration: 1,
        state: await deriveState(runtime),
        tasks: await runtime.store.listTasks(),
        steers: [await claimedSteer(runtime, "s1")],
        cwd: runtime.paths.goalCheckout,
      });
      expect(result.status).toBe("routed");
      expect(calls).toBe(1);
      const texts = await runtime.store.tasks.texts();
      expect(texts.get("beta")).toContain("PM edit");
      expect(texts.get(REPAIR)).toBe(concurrentText);
      const rejection = (await runtime.store.listRecords()).find(
        (record) => record.step === "pm-validate" && record.ok === false,
      );
      expect(causeText(rejection?.cause)).not.toContain(REPAIR);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("rejects a PM-created steer task without naming the concurrent kernel repair task and rolls back only the PM's writes", async () => {
    const { repo, runtime, harness, betaBefore } = await setupPmTurnFixture();
    try {
      await postSteer(runtime.store, "s1", "amend beta");
      let concurrentText = "";
      let calls = 0;
      harness.script(
        async (req, ctx) => {
          calls += 1;
          if (calls === 1) {
            concurrentText = await createConcurrentRepair(runtime);
            await writeTask(runtime, task("fresh", { source: "concern: 1" }));
            await runtime.store.tasks.writeText(
              "beta",
              `${betaBefore}\nPM edit\n`,
            );
          } else {
            await writeTask(runtime, task("follow", { source: "steer: s1" }));
          }
          ctx.writeOutcome(
            outcome({
              summary: "amended beta",
              steerRoutes: [
                { steer: "s1", route: "task", answer: "amended beta" },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      const result = await runSteerPm(runtime, {
        iteration: 1,
        state: await deriveState(runtime),
        tasks: await runtime.store.listTasks(),
        steers: [await claimedSteer(runtime, "s1")],
        cwd: runtime.paths.goalCheckout,
      });
      expect(result.status).toBe("routed");
      expect(calls).toBe(2);
      const texts = await runtime.store.tasks.texts();
      expect(texts.has("fresh")).toBe(false);
      expect(texts.get("beta")).toBe(betaBefore);
      expect(texts.get("follow")).toBeDefined();
      expect(texts.get(REPAIR)).toBe(concurrentText);
      const rejection = (await runtime.store.listRecords()).find(
        (record) => record.step === "pm-validate" && record.ok === false,
      );
      expect(rejection).toBeDefined();
      const detail = causeText(rejection?.cause);
      expect(detail).toContain("fresh");
      expect(detail).toContain("restored: tasks/beta.md, tasks/fresh.md");
      expect(detail).not.toContain(REPAIR);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
