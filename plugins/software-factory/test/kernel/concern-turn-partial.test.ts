/**
 * The PM concern turn's partial acceptance and batching: a listed item left
 * unjudged defers without rejecting validated judgements or stall routes,
 * hard findings still fail the rung, and one turn lists a bounded batch.
 */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import type { ForwardedConcern } from "../../src/kernel/context-pack/types.js";
import type { DerivedConcern } from "../../src/kernel/concern-dispositions.js";
import { derive, type OpenDebt } from "../../src/kernel/derive.js";
import { stallStageNeeds } from "../../src/kernel/dispatch-holds.js";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import {
  CONCERN_TURN_BATCH,
  concernTurnBatch,
  runStallPm,
  unmarkedConcerns,
  unmarkedDebts,
} from "../../src/kernel/pm.js";
import type { State } from "../../src/kernel/types.js";
import {
  CONCERN_ID,
  CONCERN_TEXT,
  pmRefusal,
  recordRisk,
  stallWithConcern,
} from "./concern-fixtures.js";
import { task } from "./helpers.js";
import { cleanupFlowRepo, whenTurn, writeTask } from "./s2-helpers.js";
import { writeHold } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

const DEBT_TEXT = "tidy the local helper";

describe("explicit concern disposition", () => {
  it("keeps validated judgements and stall routes when one listed concern is left unjudged, and the next turn lists only it", async () => {
    const { repo, runtime, harness, state } = await stallWithConcern();
    const textB = "the queue retries past its deadline";
    const textC = "the cache key ignores the tenant";
    const idB = recordedConcernId({ kind: "risk", text: textB });
    const idC = recordedConcernId({ kind: "risk", text: textC });
    const holdFile = (id: string) =>
      path.join(holdsDir(runtime.store), `${id}.yaml`);
    try {
      await recordRisk(runtime, "gamma", textB);
      await recordRisk(runtime, "gamma", textC);
      let pmCalls = 0;
      const prompts: string[] = [];
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          prompts.push(promptWithFolder(req));
          if (pmCalls === 1) {
            writeHold(runtime, CONCERN_ID, []);
            writeHold(runtime, idB, []);
            ctx.writeOutcome(
              outcome({
                summary: "pm rung 1",
                stallRoutes: [
                  { slug: "alpha", action: "leave", reason: "needs a ruling" },
                ],
              }),
            );
          } else {
            writeHold(runtime, idC, []);
            ctx.writeOutcome(outcome({ summary: "pm rung 2" }));
          }
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      const first = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
      });
      expect(pmCalls).toBe(1);
      expect(first.left).toEqual(["alpha"]);
      expect(fs.existsSync(holdFile(CONCERN_ID))).toBe(true);
      expect(fs.existsSync(holdFile(idB))).toBe(true);
      expect(fs.existsSync(holdFile(idC))).toBe(false);
      const unmarkedAfterFirst = await unmarkedConcerns(runtime);
      expect(unmarkedAfterFirst.map((concern) => concern.id)).toEqual([idC]);
      expect(
        await pmRefusal(runtime, `concern ${idC} is left unjudged`),
      ).toContain(`concern ${idC} is left unjudged`);
      const records = await runtime.store.listRecords();
      const stallRecord = records.find(
        (record) => record.step === "stall-routes",
      );
      expect(stallRecord?.ok).toBe(true);
      const serialized = JSON.stringify(stallRecord);
      expect(serialized).toContain('"slug":"alpha"');
      expect(serialized).toContain('"action":"leave"');
      await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: [],
        cwd: runtime.paths.goalCheckout,
      });
      expect(pmCalls).toBe(2);
      expect(prompts[1]).toContain(textC);
      expect(prompts[1]).not.toContain(CONCERN_TEXT);
      expect(prompts[1]).not.toContain(textB);
      expect(await unmarkedConcerns(runtime)).toEqual([]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("keeps a judged concern when a listed debt is left unjudged, then judges the debt next turn", async () => {
    const { repo, runtime, harness, state } = await stallWithConcern();
    try {
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "gamma",
          step: "implement",
          round: 1,
          actor: "agent",
        },
        {
          ok: true,
          outcome: {
            status: "done",
            summary: "gamma shipped with a debt",
            concerns: [
              { kind: "debt", calibration: "architect", text: DEBT_TEXT },
            ],
            forward: [],
          },
        },
      );
      const [debt] = await unmarkedDebts(runtime);
      if (!debt?.id) throw new Error("the raised debt is not in the register");
      const debtId = debt.id;
      const holdFile = (id: string) =>
        path.join(holdsDir(runtime.store), `${id}.yaml`);
      let pmCalls = 0;
      const prompts: string[] = [];
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          prompts.push(promptWithFolder(req));
          if (pmCalls === 1) {
            writeHold(runtime, CONCERN_ID, []);
            ctx.writeOutcome(
              outcome({
                summary: "pm rung 1",
                stallRoutes: [
                  { slug: "alpha", action: "leave", reason: "needs a ruling" },
                ],
              }),
            );
          } else {
            writeHold(runtime, debtId, []);
            ctx.writeOutcome(outcome({ summary: "pm rung 2" }));
          }
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      const first = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
      });
      expect(pmCalls).toBe(1);
      expect(first.left).toEqual(["alpha"]);
      expect(fs.existsSync(holdFile(CONCERN_ID))).toBe(true);
      expect(fs.existsSync(holdFile(debtId))).toBe(false);
      expect(await unmarkedConcerns(runtime)).toEqual([]);
      expect((await unmarkedDebts(runtime)).map((entry) => entry.id)).toEqual([
        debtId,
      ]);
      expect(
        await pmRefusal(runtime, `debt ${debtId} is left unjudged`),
      ).toContain(`debt ${debtId} is left unjudged`);
      await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: [],
        cwd: runtime.paths.goalCheckout,
      });
      expect(pmCalls).toBe(2);
      expect(prompts[1]).toContain(DEBT_TEXT);
      expect(prompts[1]).not.toContain(CONCERN_TEXT);
      expect(await unmarkedDebts(runtime)).toEqual([]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("records a stall failure when a turn judges nothing, so dispatch does not retry the batch", async () => {
    const { repo, runtime, harness, state } = await stallWithConcern();
    try {
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "pm rung 1",
              stallRoutes: [
                { slug: "alpha", action: "leave", reason: "needs a ruling" },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      const result = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
      });
      expect(result.left).toEqual(["alpha"]);
      expect(
        fs.existsSync(path.join(holdsDir(runtime.store), `${CONCERN_ID}.yaml`)),
      ).toBe(false);
      expect(
        (await unmarkedConcerns(runtime)).map((entry) => entry.id),
      ).toEqual([CONCERN_ID]);
      expect(
        await pmRefusal(runtime, `concern ${CONCERN_ID} is left unjudged`),
      ).toContain(`concern ${CONCERN_ID} is left unjudged`);
      const records = await runtime.store.listRecords();
      const tasks = await runtime.store.listTasks();
      expect(
        records.some(
          (record) => record.step === "stall-routes" && record.ok === false,
        ),
      ).toBe(true);
      expect(
        await stallStageNeeds(
          runtime,
          derive(tasks, records, runtime.configs.process.flows),
          records,
          tasks,
          1,
        ),
      ).toEqual({ slugs: [], run: false });
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("still rejects a rung with an invalid stall route even when a concern is also unjudged", async () => {
    const { repo, runtime, harness, state } = await stallWithConcern();
    const holdFile = path.join(holdsDir(runtime.store), `${CONCERN_ID}.yaml`);
    try {
      let pmCalls = 0;
      const prompts: string[] = [];
      let holdAtRetryStart = true;
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          prompts.push(promptWithFolder(req));
          if (pmCalls === 1) {
            writeHold(runtime, CONCERN_ID, []);
            ctx.writeOutcome(
              outcome({
                summary: "pm rung 1",
                stallRoutes: [
                  {
                    slug: "beta",
                    action: "leave",
                    reason: "not in this stall",
                  },
                ],
              }),
            );
          } else {
            holdAtRetryStart = fs.existsSync(holdFile);
            writeHold(runtime, CONCERN_ID, []);
            ctx.writeOutcome(
              outcome({
                summary: "pm rung 2",
                stallRoutes: [
                  { slug: "alpha", action: "leave", reason: "needs a ruling" },
                ],
              }),
            );
          }
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      const result = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
      });
      expect(pmCalls).toBe(2);
      expect(prompts[1]).toContain('slug "beta" is not in this stall');
      expect(holdAtRetryStart).toBe(false);
      expect(result.left).toEqual(["alpha"]);
      expect(fs.existsSync(holdFile)).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("still rejects a rung whose task write is invalid", async () => {
    const { repo, runtime, harness, state } = await stallWithConcern();
    const holdFile = path.join(holdsDir(runtime.store), `${CONCERN_ID}.yaml`);
    const deltaFile = path.join(runtime.store.tasksDir, "delta.md");
    try {
      let pmCalls = 0;
      const prompts: string[] = [];
      let deltaAtRetryStart = true;
      let holdAtRetryStart = true;
      harness.script(
        async (req, ctx) => {
          pmCalls += 1;
          prompts.push(promptWithFolder(req));
          if (pmCalls === 1) {
            writeHold(runtime, CONCERN_ID, []);
            await writeTask(
              runtime,
              task("delta", {
                scope: ["delta.txt"],
                body: "Do delta.\nDone when: delta works.",
              }),
            );
            ctx.writeOutcome(
              outcome({
                summary: "pm rung 1",
                stallRoutes: [
                  { slug: "alpha", action: "leave", reason: "needs a ruling" },
                ],
              }),
            );
          } else {
            deltaAtRetryStart = fs.existsSync(deltaFile);
            holdAtRetryStart = fs.existsSync(holdFile);
            writeHold(runtime, CONCERN_ID, []);
            ctx.writeOutcome(
              outcome({
                summary: "pm rung 2",
                stallRoutes: [
                  { slug: "alpha", action: "leave", reason: "needs a ruling" },
                ],
              }),
            );
          }
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      const result = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
      });
      expect(pmCalls).toBe(2);
      expect(prompts[1]).toContain("delta");
      expect(deltaAtRetryStart).toBe(false);
      expect(holdAtRetryStart).toBe(false);
      expect(result.left).toEqual(["alpha"]);
      expect(fs.existsSync(deltaFile)).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});

describe("concern turn batch", () => {
  it("orders blocking first, then oldest, caps owned debts, and counts the remainder", () => {
    const concern = (id: string): ForwardedConcern => ({
      id,
      source: "alpha implement r1",
      calibration: "architect",
      kind: "risk",
      text: `text ${id}`,
    });
    const derived = (
      id: string,
      firstSeq: number,
      raisers: DerivedConcern["raisers"] = [],
    ): DerivedConcern => ({
      id,
      kind: "risk",
      calibration: "architect",
      text: `text ${id}`,
      source: "alpha implement r1",
      occurrences: 1,
      raisers,
      evidences: [],
      firstSeq,
      lastSeq: firstSeq,
      firstText: `text ${id}`,
      firstCalibration: "architect",
      firstSource: "alpha implement r1",
      firstIteration: 1,
    });
    const concerns = Array.from({ length: CONCERN_TURN_BATCH + 1 }, (_, i) =>
      concern(`c${i}`),
    );
    const derivedMap = new Map(
      concerns.map((item, i) => [
        item.id,
        derived(
          item.id,
          i + 1,
          i === CONCERN_TURN_BATCH ? [{ slug: "alpha", seq: i + 1 }] : [],
        ),
      ]),
    );
    const debts: OpenDebt[] = [
      {
        id: "d0",
        text: "debt zero",
        calibration: "architect",
        source: "alpha implement r1",
        iteration: 1,
        seq: 1,
      },
      {
        id: "d1",
        text: "debt one",
        calibration: "architect",
        source: "alpha implement r1",
        iteration: 1,
        seq: 2,
      },
    ];
    const ownedSeqs = Array.from(
      { length: CONCERN_TURN_BATCH + 2 },
      (_, i) => (i + 1) * 10,
    );
    const owned = [...ownedSeqs].reverse().map((seq) => ({
      debt: {
        id: `o${seq}`,
        text: `owned ${seq}`,
        calibration: "architect" as const,
        source: "alpha implement r1",
        iteration: 1,
        seq,
      } satisfies OpenDebt,
      slug: `task${seq}`,
    }));
    const state = {
      tasks: { follower: { status: "pending", deps: ["alpha"] } },
    } as unknown as State;
    const batch = concernTurnBatch(concerns, debts, owned, derivedMap, state);
    // 3 unlisted concerns/debts + 2 owned overflow.
    expect(batch.remainder).toBe(5);
    expect(batch.concerns[0]?.id).toBe(`c${CONCERN_TURN_BATCH}`);
    const concernIds = batch.concerns.map((entry) => entry.id);
    expect(concernIds).toContain("c21");
    expect(concernIds).not.toContain("c22");
    expect(batch.debts.map((entry) => entry.id)).toEqual(["d0", "d1"]);
    expect(batch.concerns.length + batch.debts.length).toBe(CONCERN_TURN_BATCH);
    const cappedOwned = ownedSeqs
      .slice(0, CONCERN_TURN_BATCH)
      .map((seq) => `o${seq}`);
    expect(batch.owned).toHaveLength(CONCERN_TURN_BATCH);
    expect(batch.owned.map((entry) => entry.debt.id)).toEqual(cappedOwned);
    const ownedOnly = concernTurnBatch([], [], owned, derivedMap, state);
    expect(ownedOnly.owned.map((entry) => entry.debt.id)).toEqual(cappedOwned);
    expect(ownedOnly.concerns).toEqual([]);
    expect(ownedOnly.debts).toEqual([]);
    expect(ownedOnly.remainder).toBe(2);
  });
});
