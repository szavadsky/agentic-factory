import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { LiveAgents } from "../../src/harness/types.js";
import { derive } from "../../src/kernel/derive.js";
import { postSteer, scanInbox } from "../../src/kernel/mailbox.js";
import { runStallPm } from "../../src/kernel/pm.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { LiveSteerSessions } from "../../src/kernel/sessions.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { CONCERN_ID, recordConcern } from "./concern-fixtures.js";
import { cause, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { inboxHas, outboxOf, writeHold } from "./steer-helpers.js";
import { writePlan } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

/** The wave-end fixture plus a live session the test steers through. */
async function concernWithLive(
  steerSession: (message: string) => Promise<void>,
) {
  // Keep the git repo: the stall brief reads the integration branch.
  // Skip prepareIntegrationCheckout and add the integration worktree
  // directly (one spawn), as the pack-overflow fixture does.
  const { repo, goal } = setupFlowRepo({ commitConfig: false });
  const agents: LiveAgents = {
    list: async () => [],
    steer: async () => {},
    steerSession,
  };
  const harness = new FakeHarness({ id: "fake", live: () => agents });
  const runtime = await makeRuntime(
    repo,
    goal,
    { fake: harness },
    {
      prepareIntegrationCheckout: false,
    },
  );
  repo.git([
    "worktree",
    "add",
    "-b",
    runtime.paths.integrationBranch,
    runtime.paths.goalCheckout,
  ]);
  writePlan(runtime);
  for (const slug of ["alpha", "gamma"]) {
    await writeTask(
      runtime,
      task(slug, {
        scope: [`${slug}.txt`],
        body: `Do ${slug}.\nDone when: ${slug} works.`,
      }),
    );
  }
  await runtime.store.appendRecord(
    scriptMeta(1, "park", { slug: "alpha", round: 1 }),
    { ok: true, cause: cause("blocked: alpha stuck") },
  );
  await recordConcern(runtime, "alpha");
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  return { repo, runtime, harness, state, sessions: new LiveSteerSessions() };
}

/** Offers a posted steer to the running turn, as the dispatch watch does. */
async function offerSteer(
  runtime: KernelRuntime,
  sessions: LiveSteerSessions,
  id: string,
  urgent = false,
): Promise<boolean> {
  const found = (await scanInbox(runtime.store, { settleMs: 0 })).find(
    (steer) => steer.id === id,
  );
  if (!found) throw new Error(`${id} was not posted`);
  return sessions.inject(urgent ? { ...found, urgent: true } : found);
}

/** Offers the posted s9 steer to the running turn, as the dispatch watch does. */
async function offerS9(
  runtime: KernelRuntime,
  sessions: LiveSteerSessions,
  urgent = false,
): Promise<boolean> {
  return offerSteer(runtime, sessions, "s9", urgent);
}

/** A task-steer needs a task-file change to be accepted. */
function amendGamma(runtime: KernelRuntime, note: string): void {
  fs.appendFileSync(
    path.join(runtime.store.tasksDir, "gamma.md"),
    `\nPM amendment: ${note}\n`,
    "utf8",
  );
}

describe("late steer in a running concern flight", () => {
  it("routes an injected steer in the concern turn that hosts it", async () => {
    const injected: string[] = [];
    const injectedVisible: string[] = [];
    const { repo, runtime, harness, state, sessions } = await concernWithLive(
      async (message) => {
        injected.push(message);
        injectedVisible.push(promptWithFolder({ prompt: message }));
      },
    );
    try {
      const claimed: string[] = [];
      let calls = 0;
      const pm: FakeTurnHandler = async (req, ctx) => {
        calls += 1;
        writeHold(runtime, CONCERN_ID, []);
        await postSteer(runtime.store, "s9", "Keep gamma small.");
        expect(await offerS9(runtime, sessions)).toBe(true);
        amendGamma(runtime, "gamma stays small");
        ctx.writeOutcome(
          outcome({
            summary: "left alpha, routed s9",
            stallRoutes: [
              { slug: "alpha", action: "leave", reason: "needs a ruling" },
            ],
            steerRoutes: [
              { steer: "s9", route: "task", answer: "gamma kept small" },
            ],
          }),
        );
        return fakeTurnResult(req);
      };
      harness.script(pm, { when: whenTurn({ step: "pm" }), fallback: true });

      const result = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
        liveSteers: sessions,
        onClaim: (steer) => claimed.push(steer.id),
      });

      expect(calls).toBe(1);
      expect(result.left).toEqual(["alpha"]);
      expect(injected).toHaveLength(1);
      expect(injected[0]).toContain("Keep gamma small.");
      expect(injectedVisible).toHaveLength(1);
      expect(injectedVisible[0]).toContain("s9");
      expect(injectedVisible[0]).toContain("Keep gamma small.");
      expect(claimed).toEqual(["s9"]);
      expect(inboxHas(runtime, "s9")).toBe(false);
      expect(outboxOf(runtime, "s9")).toContain("gamma kept small");
      const records = await runtime.store.listRecords();
      const steerRecords = records.filter((rec) => rec.step === "steer-routes");
      expect(steerRecords).toHaveLength(1);
      expect(steerRecords[0]?.outcome?.steerRoutes).toEqual([
        { steer: "s9", route: "task", answer: "gamma kept small" },
      ]);
      expect(records.some((rec) => rec.step === "stall-routes" && rec.ok)).toBe(
        true,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("queues the steer for a later turn when the harness refuses injection", async () => {
    let attempts = 0;
    const { repo, runtime, harness, state, sessions } = await concernWithLive(
      async () => {
        attempts += 1;
        throw new Error("session refused the steer");
      },
    );
    try {
      const claimed: string[] = [];
      const pm: FakeTurnHandler = async (req, ctx) => {
        writeHold(runtime, CONCERN_ID, []);
        await postSteer(runtime.store, "s9", "Keep gamma small.");
        expect(await offerS9(runtime, sessions)).toBe(false);
        ctx.writeOutcome(
          outcome({
            summary: "left alpha",
            stallRoutes: [
              { slug: "alpha", action: "leave", reason: "needs a ruling" },
            ],
          }),
        );
        return fakeTurnResult(req);
      };
      harness.script(pm, { when: whenTurn({ step: "pm" }), fallback: true });

      const result = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
        liveSteers: sessions,
        onClaim: (steer) => claimed.push(steer.id),
      });

      expect(result.left).toEqual(["alpha"]);
      expect(attempts).toBe(1);
      expect(claimed).toEqual([]);
      expect(inboxHas(runtime, "s9")).toBe(true);
      const records = await runtime.store.listRecords();
      expect(records.some((rec) => rec.step === "steer-routes")).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("never offers an urgent steer to the concern session", async () => {
    const injected: string[] = [];
    const { repo, runtime, harness, state, sessions } = await concernWithLive(
      async (message) => {
        injected.push(message);
      },
    );
    try {
      const pm: FakeTurnHandler = async (req, ctx) => {
        writeHold(runtime, CONCERN_ID, []);
        await postSteer(runtime.store, "s9", "Stop everything now.");
        expect(await offerS9(runtime, sessions, true)).toBe(false);
        ctx.writeOutcome(
          outcome({
            summary: "left alpha",
            stallRoutes: [
              { slug: "alpha", action: "leave", reason: "needs a ruling" },
            ],
          }),
        );
        return fakeTurnResult(req);
      };
      harness.script(pm, { when: whenTurn({ step: "pm" }), fallback: true });

      const result = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
        liveSteers: sessions,
      });

      expect(result.left).toEqual(["alpha"]);
      expect(injected).toEqual([]);
      expect(inboxHas(runtime, "s9")).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("rejects an invalid injected route without publishing it, then accepts the repair rung", async () => {
    const injected: string[] = [];
    const { repo, runtime, harness, state, sessions } = await concernWithLive(
      async (message) => {
        injected.push(message);
      },
    );
    try {
      const holdPath = path.join(
        runtime.store.goalDir,
        "mailbox/holds",
        `${CONCERN_ID}.yaml`,
      );
      let calls = 0;
      let holdAtRetry: boolean | undefined;
      let inboxAtRetry: boolean | undefined;
      let retryAsk: string | undefined;
      const pm: FakeTurnHandler = async (req, ctx) => {
        calls += 1;
        if (calls === 1) {
          await postSteer(runtime.store, "s9", "Keep gamma small.");
          expect(await offerS9(runtime, sessions)).toBe(true);
        } else {
          holdAtRetry = fs.existsSync(holdPath);
          inboxAtRetry = inboxHas(runtime, "s9");
          retryAsk = promptWithFolder(req);
          amendGamma(runtime, "gamma stays small");
        }
        writeHold(runtime, CONCERN_ID, []);
        ctx.writeOutcome(
          outcome({
            summary: `rung ${calls}`,
            stallRoutes: [
              { slug: "alpha", action: "leave", reason: "needs a ruling" },
            ],
            steerRoutes: [
              { steer: "s9", route: "task", answer: "gamma kept small" },
            ],
          }),
        );
        return fakeTurnResult(req);
      };
      harness.script(pm, { when: whenTurn({ step: "pm" }), fallback: true });

      const result = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
        liveSteers: sessions,
      });

      expect(calls).toBe(2);
      expect(result.left).toEqual(["alpha"]);
      expect(injected).toHaveLength(1);
      // The rejected rung published nothing: its concern hold expired with
      // it and the steer stayed queued until the accepted rung answered it.
      expect(holdAtRetry).toBe(false);
      expect(inboxAtRetry).toBe(true);
      // The repair rung's steers index is the one-line `- id (file): first
      // line` list, never the full indented steer body.
      const indexMarker = "## steps/pm/context/steers_index.md\n\n";
      const indexAt = (retryAsk ?? "").indexOf(indexMarker);
      expect(indexAt).toBeGreaterThan(-1);
      expect(
        (retryAsk ?? "")
          .slice(indexAt + indexMarker.length)
          .startsWith("- s9 (mailbox/inbox/s9.md): Keep gamma small."),
      ).toBe(true);
      expect(inboxHas(runtime, "s9")).toBe(false);
      expect(outboxOf(runtime, "s9")).toContain("gamma kept small");
      const records = await runtime.store.listRecords();
      expect(records.filter((rec) => rec.step === "steer-routes")).toHaveLength(
        1,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("queues an injected steer the PM leaves unrouted without failing the rung", async () => {
    const injected: string[] = [];
    const { repo, runtime, harness, state, sessions } = await concernWithLive(
      async (message) => {
        injected.push(message);
      },
    );
    try {
      const claimed: string[] = [];
      const pm: FakeTurnHandler = async (req, ctx) => {
        writeHold(runtime, CONCERN_ID, []);
        await postSteer(runtime.store, "s9", "Keep gamma small.");
        expect(await offerS9(runtime, sessions)).toBe(true);
        ctx.writeOutcome(
          outcome({
            summary: "left alpha",
            stallRoutes: [
              { slug: "alpha", action: "leave", reason: "needs a ruling" },
            ],
          }),
        );
        return fakeTurnResult(req);
      };
      harness.script(pm, { when: whenTurn({ step: "pm" }), fallback: true });

      const result = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
        liveSteers: sessions,
        onClaim: (steer) => claimed.push(steer.id),
      });

      expect(result.left).toEqual(["alpha"]);
      expect(injected).toHaveLength(1);
      expect(claimed).toEqual([]);
      expect(inboxHas(runtime, "s9")).toBe(true);
      const records = await runtime.store.listRecords();
      expect(records.some((rec) => rec.step === "steer-routes")).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("routes an injected steer in a concerns-only flight and queues a second steer it leaves unrouted", async () => {
    const injected: string[] = [];
    const { repo, runtime, harness, state, sessions } = await concernWithLive(
      async (message) => {
        injected.push(message);
      },
    );
    try {
      const claimed: string[] = [];
      const pm: FakeTurnHandler = async (req, ctx) => {
        writeHold(runtime, CONCERN_ID, []);
        await postSteer(runtime.store, "s9", "Keep gamma small.");
        await postSteer(runtime.store, "s10", "Keep delta small.");
        expect(await offerSteer(runtime, sessions, "s9")).toBe(true);
        expect(await offerSteer(runtime, sessions, "s10")).toBe(true);
        amendGamma(runtime, "gamma stays small");
        ctx.writeOutcome(
          outcome({
            summary: "routed s9 in concerns-only flight",
            steerRoutes: [
              { steer: "s9", route: "task", answer: "gamma kept small" },
            ],
          }),
        );
        return fakeTurnResult(req);
      };
      harness.script(pm, { when: whenTurn({ step: "pm" }), fallback: true });

      const result = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: [],
        cwd: runtime.paths.goalCheckout,
        liveSteers: sessions,
        onClaim: (steer) => claimed.push(steer.id),
      });

      expect(result.left).toEqual([]);
      expect(injected).toHaveLength(2);
      expect(claimed).toEqual(["s9"]);
      expect(inboxHas(runtime, "s9")).toBe(false);
      expect(outboxOf(runtime, "s9")).toContain("gamma kept small");
      expect(inboxHas(runtime, "s10")).toBe(true);
      const records = await runtime.store.listRecords();
      const steerRecords = records.filter((rec) => rec.step === "steer-routes");
      expect(steerRecords).toHaveLength(1);
      expect(steerRecords[0]?.outcome?.steerRoutes).toEqual([
        { steer: "s9", route: "task", answer: "gamma kept small" },
      ]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
