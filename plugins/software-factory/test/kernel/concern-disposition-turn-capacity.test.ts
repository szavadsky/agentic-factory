/**
 * Capacity scheduling of PM concern turns: a turn aggregates while eligible
 * work fills capacity and runs when the pool empties or the ready work
 * cannot fill it (gated, frozen, held, epic-drained or type-blocked),
 * without retrying a failed batch. Fold, batch and single-flight rules
 * live in concern-disposition-turn.test.ts; mid-iteration and background
 * triggers live in concern-disposition-turn-mid-iteration.test.ts.
 */

import { describe, expect, it } from "bun:test";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { makeCause } from "../../src/kernel/cause.js";
import { derive } from "../../src/kernel/derive.js";
import { pollConcernTurn } from "../../src/kernel/dispatch-concerns.js";
import { STALL_ROUTES_STEP } from "../../src/kernel/pm.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { CONCERN_ID, recordConcern } from "./concern-fixtures.js";
import { withFlow } from "./flow-harness.js";
import { task, waveDispatchState } from "./helpers.js";
import { whenTurn, writeTask } from "./s2-helpers.js";
import { writeHold, writePlan } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";

describe("capacity scheduling", () => {
  it("aggregates while eligible work fills capacity, then runs when the pool empties", async () => {
    await withFlow({}, async ({ harness, runtime }) => {
      writePlan(runtime);
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await recordConcern(runtime, "beta");
      let pmCalls = 0;
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          writeHold(runtime, CONCERN_ID, []);
          ctx.writeOutcome(outcome({ summary: "forwarded" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const tasks = await runtime.store.listTasks();
      const records = await runtime.store.listRecords();
      const state = waveDispatchState(runtime);
      const snapshot = derive(tasks, records, runtime.configs.process.flows);
      expect(
        await pollConcernTurn(state, snapshot, tasks, records),
      ).toMatchObject({ ran: false });
      expect(pmCalls).toBe(0);
      state.running.set("alpha", { promise: Promise.resolve(), agent: true });
      state.running.set("beta", { promise: Promise.resolve(), agent: true });
      expect(
        await pollConcernTurn(state, snapshot, tasks, records),
      ).toMatchObject({ ran: true });
      expect(pmCalls).toBe(1);
    });
  }, 60_000);

  it("runs at once when ready work is gated and cannot fill capacity", async () => {
    await withFlow({}, async ({ harness, runtime }) => {
      writePlan(runtime);
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await recordConcern(runtime, "beta");
      let pmCalls = 0;
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          writeHold(runtime, CONCERN_ID, []);
          ctx.writeOutcome(outcome({ summary: "forwarded" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const tasks = await runtime.store.listTasks();
      const records = await runtime.store.listRecords();
      const state = waveDispatchState(runtime);
      const snapshot = derive(tasks, records, runtime.configs.process.flows);
      // A development-lane gate refuses builder steps and checks alike
      // (concern-gating), so no candidate admission would start.
      expect(
        await pollConcernTurn(state, snapshot, tasks, records, undefined, {
          slugs: new Map<string, string>(),
          gates: new Set([CONCERN_ID]),
        }),
      ).toMatchObject({ ran: true });
      expect(pmCalls).toBe(1);
    });
  }, 60_000);

  it("runs when the iteration turn budget is spent and cannot fill capacity", async () => {
    await withFlow({ limits: { turns: 1 } }, async ({ harness, runtime }) => {
      writePlan(runtime);
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await recordConcern(runtime, "beta");
      let pmCalls = 0;
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          writeHold(runtime, CONCERN_ID, []);
          ctx.writeOutcome(outcome({ summary: "forwarded" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const tasks = await runtime.store.listTasks();
      const records = await runtime.store.listRecords();
      const state = waveDispatchState(runtime);
      const snapshot = derive(tasks, records, runtime.configs.process.flows);
      // beta's checks are script work the turn budget does not charge and
      // alpha's step is over budget, so checks alone fill capacity.
      expect(
        await pollConcernTurn(state, snapshot, tasks, records),
      ).toMatchObject({ ran: false });
      expect(pmCalls).toBe(0);
      await runtime.store.appendRecord(
        scriptMeta(1, "checks", { slug: "beta" }),
        { ok: true },
      );
      const refreshedTasks = await runtime.store.listTasks();
      const refreshedRecords = await runtime.store.listRecords();
      const refreshedSnapshot = derive(
        refreshedTasks,
        refreshedRecords,
        runtime.configs.process.flows,
      );
      // checks settled, both remaining candidates are agent steps over the
      // spent budget.
      expect(
        await pollConcernTurn(
          state,
          refreshedSnapshot,
          refreshedTasks,
          refreshedRecords,
        ),
      ).toMatchObject({ ran: true });
      expect(pmCalls).toBe(1);
    });
  }, 60_000);

  it("runs when every ready successor is held", async () => {
    await withFlow({}, async ({ harness, runtime }) => {
      writePlan(runtime);
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await recordConcern(runtime, "beta");
      // Beta is past its script checks, on an agent step like alpha, so a
      // slug hold refuses both candidates (started checks would still run).
      await runtime.store.appendRecord(
        scriptMeta(1, "checks", { slug: "beta" }),
        { ok: true },
      );
      let pmCalls = 0;
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          writeHold(runtime, CONCERN_ID, []);
          ctx.writeOutcome(outcome({ summary: "forwarded" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const tasks = await runtime.store.listTasks();
      const records = await runtime.store.listRecords();
      const state = waveDispatchState(runtime);
      const snapshot = derive(tasks, records, runtime.configs.process.flows);
      // Both ready successors are slug-held and neither has started, so
      // admission refuses every candidate: held work cannot fill
      // capacity, wave exhaustion by holds included.
      expect(
        await pollConcernTurn(state, snapshot, tasks, records, undefined, {
          slugs: new Map([
            ["alpha", "s1"],
            ["beta", "s1"],
          ]),
          gates: new Set<string>(),
        }),
      ).toMatchObject({ ran: true });
      expect(pmCalls).toBe(1);
    });
  }, 60_000);

  it("join dependent keeps ordinary concern off fast path until other deps land", async () => {
    await withFlow({}, async ({ harness, runtime }) => {
      writePlan(runtime);
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await writeTask(
        runtime,
        task("join", { deps: ["alpha", "beta"], scope: ["join.txt"] }),
      );
      await recordConcern(runtime, "alpha");
      let pmCalls = 0;
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          writeHold(runtime, CONCERN_ID, []);
          ctx.writeOutcome(outcome({ summary: "forwarded" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const tasks = await runtime.store.listTasks();
      const records = await runtime.store.listRecords();
      const state = waveDispatchState(runtime);
      const snapshot = derive(tasks, records, runtime.configs.process.flows);
      // The join dependent still waits on beta, so ready work fills
      // capacity and the ordinary concern keeps aggregating.
      expect(
        await pollConcernTurn(state, snapshot, tasks, records),
      ).toMatchObject({ ran: false });
      expect(pmCalls).toBe(0);
      const beta = snapshot.tasks.beta;
      if (!beta) throw new Error("beta task missing from snapshot");
      beta.status = "merged";
      // With beta landed the join no longer keeps the pool filled, so the
      // concern runs.
      expect(
        await pollConcernTurn(state, snapshot, tasks, records),
      ).toMatchObject({ ran: true });
      expect(pmCalls).toBe(1);
    });
  }, 60_000);
});

describe("capacity scheduling: refusals that cannot fill capacity", () => {
  it("runs when the dev-pipeline already failed and no other work fills capacity", async () => {
    await withFlow({}, async ({ harness, runtime }) => {
      writePlan(runtime);
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await recordConcern(runtime, "beta");
      let pmCalls = 0;
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          writeHold(runtime, CONCERN_ID, []);
          ctx.writeOutcome(outcome({ summary: "forwarded" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const tasks = await runtime.store.listTasks();
      const records = await runtime.store.listRecords();
      const state = waveDispatchState(runtime);
      const snapshot = derive(tasks, records, runtime.configs.process.flows);
      snapshot.cicdConcern = {
        concernSeq: 1,
        slug: "alpha",
        step: "implement",
        kind: "failing",
        summary: "goal pipeline red",
      };
      // The pipeline is the only candidate admission would start, so the
      // ordinary concern keeps aggregating while it can fill capacity.
      expect(
        await pollConcernTurn(state, snapshot, tasks, records),
      ).toMatchObject({ ran: false });
      expect(pmCalls).toBe(0);
      // Once the pipeline has failed this iteration, admission refuses it
      // on every pass: it no longer fills capacity and PM is reached.
      state.cicdPipelineFailed = "dev-pipeline failed";
      expect(
        await pollConcernTurn(state, snapshot, tasks, records),
      ).toMatchObject({ ran: true });
      expect(pmCalls).toBe(1);
    });
  }, 60_000);

  it("does not retry a failed batch", async () => {
    await withFlow({}, async ({ harness, runtime }) => {
      writePlan(runtime);
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await recordConcern(runtime, "alpha");
      let pmCalls = 0;
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          ctx.writeOutcome(outcome({ summary: "judged nothing" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const tasks = await runtime.store.listTasks();
      const records = await runtime.store.listRecords();
      const state = waveDispatchState(runtime);
      state.running.set("alpha", { promise: Promise.resolve(), agent: true });
      const snapshot = derive(tasks, records, runtime.configs.process.flows);
      expect(
        await pollConcernTurn(state, snapshot, tasks, records),
      ).toMatchObject({ ran: true });
      const callsAfterFirst = pmCalls;
      expect(callsAfterFirst).toBeGreaterThan(0);
      const refreshedTasks = await runtime.store.listTasks();
      const refreshedRecords = await runtime.store.listRecords();
      const refreshedSnapshot = derive(
        refreshedTasks,
        refreshedRecords,
        runtime.configs.process.flows,
      );
      expect(
        await pollConcernTurn(
          state,
          refreshedSnapshot,
          refreshedTasks,
          refreshedRecords,
        ),
      ).toMatchObject({ ran: false });
      expect(pmCalls).toBe(callsAfterFirst);
    });
  }, 60_000);

  it("retries a failed batch from before this launch, not one failed during it", async () => {
    await withFlow({}, async ({ harness, runtime }) => {
      writePlan(runtime);
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await recordConcern(runtime, "beta");
      // A stall-routes script failure in the current iteration for the
      // open concern blocks launching a PM turn while the launch
      // watermark is still behind it.
      const failed = await runtime.store.appendRecord(
        scriptMeta(1, STALL_ROUTES_STEP),
        {
          ok: false,
          cause: makeCause("invalid-outcome", "ladder exhausted"),
        },
      );
      let pmCalls = 0;
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          writeHold(runtime, CONCERN_ID, []);
          ctx.writeOutcome(outcome({ summary: "forwarded" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const tasks = await runtime.store.listTasks();
      const records = await runtime.store.listRecords();
      const state = waveDispatchState(runtime);
      const snapshot = derive(tasks, records, runtime.configs.process.flows);
      // Default watermark: the failed stall-routes record is ahead of it,
      // so no PM turn is launched for the open concern.
      expect(
        await pollConcernTurn(state, snapshot, tasks, records),
      ).toMatchObject({ ran: false });
      expect(pmCalls).toBe(0);
      state.running.set("alpha", { promise: Promise.resolve(), agent: true });
      state.running.set("beta", { promise: Promise.resolve(), agent: true });
      // Resume: move the launch watermark to the failure seq so the
      // failed record is no longer ahead of it, and the PM turn runs.
      state.launchSeqAfter = failed.seq;
      expect(
        await pollConcernTurn(state, snapshot, tasks, records),
      ).toMatchObject({ ran: true });
      expect(pmCalls).toBe(1);
    });
  }, 60_000);

  it("runs when every ready successor is frozen by an infra fault", async () => {
    await withFlow({}, async ({ harness, runtime }) => {
      writePlan(runtime);
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await recordConcern(runtime, "beta");
      let pmCalls = 0;
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          writeHold(runtime, CONCERN_ID, []);
          ctx.writeOutcome(outcome({ summary: "forwarded" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const tasks = await runtime.store.listTasks();
      const records = await runtime.store.listRecords();
      const state = waveDispatchState(runtime);
      const snapshot = derive(tasks, records, runtime.configs.process.flows);
      expect(
        await pollConcernTurn(state, snapshot, tasks, records),
      ).toMatchObject({ ran: false });
      expect(pmCalls).toBe(0);
      for (const slug of ["alpha", "beta"]) {
        state.infra.set(slug, {
          cause: "frozen",
          retries: 1,
          due: false,
          retry: false,
        });
      }
      expect(
        await pollConcernTurn(state, snapshot, tasks, records),
      ).toMatchObject({ ran: true });
      expect(pmCalls).toBe(1);
    });
  }, 60_000);

  it("runs when every ready successor's task type is blocked", async () => {
    await withFlow({}, async ({ harness, runtime }) => {
      writePlan(runtime);
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await recordConcern(runtime, "beta");
      let pmCalls = 0;
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          writeHold(runtime, CONCERN_ID, []);
          ctx.writeOutcome(outcome({ summary: "forwarded" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const tasks = await runtime.store.listTasks();
      const records = await runtime.store.listRecords();
      const state = waveDispatchState(runtime);
      const snapshot = derive(tasks, records, runtime.configs.process.flows);
      // The task files admission reads, type-blocked on both successors.
      const typed = tasks.map((t) => ({ ...t, type: "blocked-type" }));
      expect(
        await pollConcernTurn(state, snapshot, typed, records),
      ).toMatchObject({ ran: false });
      expect(pmCalls).toBe(0);
      runtime.infraHandling = {
        incidents: [],
        advisoryGates: new Set(),
        blockedTaskTypes: new Set(["blocked-type"]),
      };
      expect(
        await pollConcernTurn(state, snapshot, typed, records),
      ).toMatchObject({ ran: true });
      expect(pmCalls).toBe(1);
    });
  }, 60_000);

  it("runs when every ready successor is epic-drained", async () => {
    await withFlow({}, async ({ harness, runtime }) => {
      writePlan(runtime);
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await recordConcern(runtime, "beta");
      // Beta is past its script checks, on an agent step like alpha, so an
      // epic drain refuses both candidates (started checks would still run).
      await runtime.store.appendRecord(
        scriptMeta(1, "checks", { slug: "beta" }),
        { ok: true },
      );
      let pmCalls = 0;
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          writeHold(runtime, CONCERN_ID, []);
          ctx.writeOutcome(outcome({ summary: "forwarded" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const tasks = await runtime.store.listTasks();
      const records = await runtime.store.listRecords();
      const state = waveDispatchState(runtime);
      const snapshot = derive(tasks, records, runtime.configs.process.flows);
      // The task files admission reads, both in the drained epic.
      const epicTasks = tasks.map((t) => ({ ...t, epic: "e1" }));
      expect(
        await pollConcernTurn(state, snapshot, epicTasks, records),
      ).toMatchObject({ ran: false });
      expect(pmCalls).toBe(0);
      state.epicDrains.set("e1", makeCause("boundary", "epic drained"));
      expect(
        await pollConcernTurn(state, snapshot, epicTasks, records),
      ).toMatchObject({ ran: true });
      expect(pmCalls).toBe(1);
    });
  }, 60_000);
});
