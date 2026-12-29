/**
 * Admission continuity during one tracked boundary PM flight: unrelated
 * eligible work starts up to the actual free permits while a concern turn
 * decides, a task made eligible by the turn's settlement starts only after
 * the refresh, an affected task held on settlement never starts from the
 * stale pass, and an urgent steer drains independent of the flight.
 */

import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { integrationExclusive } from "../../src/kernel/integration-lock.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { spikeReportPath } from "../../src/kernel/spike-report.js";
import { semaphoresFor } from "../../src/kernel/semaphores.js";
import { noBound } from "../helpers/consult-bound.js";
import { CONCERN_ID } from "./concern-fixtures.js";
import { withFlow } from "./flow-harness.js";
import { causeText, task } from "./helpers.js";
import { approver } from "./saga-helpers.js";
import { whenTurn, writeTask } from "./s2-helpers.js";
import { writeHold, writePlan } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";
import {
  gatedImplement,
  makeGate,
  raiseBlockingConcern,
  scriptGatedPm,
  waitUntil,
  waitUntilAsync,
} from "./pm-flight-helpers.js";
import { steerWatchObserver } from "./steer-watch-helpers.js";

describe("PM flight admission continuity", () => {
  it("starts queued work as the shared subscription permit frees during a pending concern turn", async () => {
    await withFlow(
      {
        semaphores: [
          { name: "overall", max: 5 },
          { name: "pool", max: 1 },
        ],
        limits: { overallSemaphore: "overall" },
        subscriptions: { implementer: "pool" },
      },
      async ({ harness, runtime }) => {
        writePlan(runtime);
        for (const slug of ["t1", "t2"])
          await writeTask(runtime, task(slug, { scope: [`${slug}.txt`] }));
        await raiseBlockingConcern(runtime);
        const pmGate = makeGate();
        const pm = scriptGatedPm(harness, pmGate, () =>
          writeHold(runtime, CONCERN_ID, []),
        );
        const gates = new Map([
          ["t1", makeGate()],
          ["t2", makeGate()],
        ]);
        const active = new Set<string>();
        const calls: string[] = [];
        harness.script(gatedImplement(gates, active, calls), {
          when: whenTurn({ step: "implement" }),
          fallback: true,
        });
        harness.script(approver("approved"), {
          when: whenTurn({ step: "review" }),
          fallback: true,
        });
        const semaphores = semaphoresFor(runtime.configs);
        let sawPoolBlocked = false;
        const origTryAcquireHold = semaphores.tryAcquireHold.bind(semaphores);
        const semSpy = spyOn(semaphores, "tryAcquireHold").mockImplementation(
          (names) => {
            const hold = origTryAcquireHold(names);
            if (
              hold === undefined &&
              semaphores.held("pool") >= 1 &&
              names.includes("pool")
            ) {
              sawPoolBlocked = true;
            }
            return hold;
          },
        );
        try {
          const dispatched = runDispatch(runtime, {
            ...noBound,
            iteration: 1,
            seenSteers: [],
            steerWatchTickMs: 20,
          });
          expect(
            await waitUntil(() => pm.count === 1 && active.has("t1")),
          ).toBe(true);
          // The pool permit rides with t1's turn: wait until dispatch actually
          // probes the pool and leaves t2 waiting despite free overall permits.
          expect(await waitUntil(() => sawPoolBlocked)).toBe(true);
          expect(active.has("t2")).toBe(false);
          gates.get("t1")!.release();
          // Capacity frees during PM work: t2 starts beside the pending turn.
          expect(await waitUntil(() => active.has("t2"))).toBe(true);
          expect(pm.count).toBe(1);
          pmGate.release();
          gates.get("t2")!.release();
          expect((await dispatched).reason).toBe("boundary");
          expect(pm.count).toBe(1);
        } finally {
          semSpy.mockRestore();
          pmGate.release();
          for (const gate of gates.values()) gate.release();
        }
      },
    );
  });

  it("starts a newly eligible dependent while the concern turn is still pending", async () => {
    await withFlow(
      {
        semaphores: [{ name: "overall", max: 5 }],
        limits: { overallSemaphore: "overall" },
      },
      async ({ harness, runtime }) => {
        writePlan(runtime);
        await writeTask(
          runtime,
          task("probe", { kind: "spike", flow: "spike" }),
        );
        await writeTask(
          runtime,
          task("late", { deps: ["probe"], scope: ["late.txt"] }),
        );
        await raiseBlockingConcern(runtime);
        const pmGate = makeGate();
        const pm = scriptGatedPm(harness, pmGate, () =>
          writeHold(runtime, CONCERN_ID, []),
        );
        const probeGate = makeGate();
        const active = new Set<string>();
        const calls: string[] = [];
        harness.script(
          async (req, ctx) => {
            const slug = path.basename(req.cwd!);
            calls.push(slug);
            active.add(slug);
            if (slug === "probe") {
              await probeGate.promise;
              const report = path.join(req.cwd!, spikeReportPath("probe"));
              fs.mkdirSync(path.dirname(report), { recursive: true });
              fs.writeFileSync(report, "# Finding\n\nIt works.\n", "utf8");
            }
            fs.writeFileSync(
              path.join(req.cwd!, `${slug}.txt`),
              `${slug}\n`,
              "utf8",
            );
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: `${slug} implemented`,
                changeSummary: `add ${slug}.txt`,
              }),
            );
            return fakeTurnResult(req);
          },
          {
            when: whenTurn({ step: "implement" }),
            fallback: true,
          },
        );
        harness.script(approver("approved"), {
          when: whenTurn({ step: "review" }),
          fallback: true,
        });
        try {
          const dispatched = runDispatch(runtime, {
            ...noBound,
            iteration: 1,
            seenSteers: [],
            steerWatchTickMs: 20,
          });
          expect(
            await waitUntil(() => pm.count === 1 && active.has("probe")),
          ).toBe(true);
          // The probe finish makes late eligible; the fresh read on the
          // spike's settle admits it beside the pending PM turn.
          probeGate.release();
          expect(await waitUntil(() => active.has("late"), 60_000)).toBe(true);
          expect(pm.count).toBe(1);
          pmGate.release();
          expect((await dispatched).reason).toBe("boundary");
          expect(pm.count).toBe(1);
        } finally {
          pmGate.release();
          probeGate.release();
        }
      },
    );
  });

  it("never starts the task held on settlement once capacity frees after the flight", async () => {
    await withFlow(
      {
        semaphores: [
          { name: "overall", max: 5 },
          { name: "pool", max: 1 },
        ],
        limits: { overallSemaphore: "overall" },
        subscriptions: { implementer: "pool" },
      },
      async ({ harness, runtime }) => {
        writePlan(runtime);
        for (const slug of ["alpha", "beta"])
          await writeTask(runtime, task(slug, { scope: [`${slug}.txt`] }));
        await raiseBlockingConcern(runtime);
        const pmGate = makeGate();
        const pm = scriptGatedPm(harness, pmGate, () =>
          writeHold(runtime, CONCERN_ID, ["beta"]),
        );
        const alphaGate = makeGate();
        const gates = new Map([["alpha", alphaGate]]);
        const active = new Set<string>();
        const calls: string[] = [];
        harness.script(gatedImplement(gates, active, calls), {
          when: whenTurn({ step: "implement" }),
          fallback: true,
        });
        harness.script(approver("approved"), {
          when: whenTurn({ step: "review" }),
          fallback: true,
        });
        try {
          const dispatched = runDispatch(runtime, {
            ...noBound,
            iteration: 1,
            seenSteers: [],
            steerWatchTickMs: 20,
          });
          expect(
            await waitUntil(
              () => pm.count === 1 && active.has("alpha"),
              60_000,
            ),
          ).toBe(true);
          pmGate.release();
          expect(
            await waitUntilAsync(
              async () =>
                (await runtime.store.listRecords()).some(
                  (record) => record.step === "pm" && record.endedAt,
                ),
              60_000,
            ),
          ).toBe(true);
          // PM ladder holds the integration lock until it returns;
          // acquiring it proves the ladder is done. The holds reload
          // inside the turn work finishes before the settled flag; alpha
          // still holds the pool permit meanwhile, so no admission can
          // race the refresh.
          await integrationExclusive(runtime, async () => {});
          alphaGate.release();
          expect((await dispatched).reason).toBe("boundary");
          expect(pm.count).toBe(1);
          expect(calls.filter((slug) => slug === "beta")).toEqual([]);
        } finally {
          pmGate.release();
          alphaGate.release();
        }
      },
    );
  });

  it("drains on an urgent steer during a pending concern turn and accounts the flight at wave end", async () => {
    await withFlow(
      {
        semaphores: [{ name: "overall", max: 1 }],
        limits: { overallSemaphore: "overall" },
      },
      async ({ harness, runtime }) => {
        writePlan(runtime);
        for (const slug of ["t1", "t2"])
          await writeTask(runtime, task(slug, { scope: [`${slug}.txt`] }));
        await raiseBlockingConcern(runtime);
        const pmGate = makeGate();
        const pm = scriptGatedPm(harness, pmGate, () =>
          writeHold(runtime, CONCERN_ID, []),
        );
        const t1Gate = makeGate();
        const gates = new Map([["t1", t1Gate]]);
        const active = new Set<string>();
        const calls: string[] = [];
        harness.script(gatedImplement(gates, active, calls), {
          when: whenTurn({ step: "implement" }),
          fallback: true,
        });
        harness.script(approver("approved"), {
          when: whenTurn({ step: "review" }),
          fallback: true,
        });
        const watch = steerWatchObserver();
        try {
          const dispatched = runDispatch(runtime, {
            ...noBound,
            iteration: 1,
            seenSteers: [],
            steerWatchTickMs: 20,
            onSteerWatchTick: watch.onTick,
          });
          expect(
            await waitUntil(() => pm.count === 1 && active.has("t1")),
          ).toBe(true);
          await postSteer(
            runtime.store,
            "s-urgent",
            "---\nurgent: true\n---\nStop and consult the owner.",
          );
          // Wait until the watch announces s-urgent while the flight is active:
          // the drain lands beside the flight, t2 never starts, and t1 runs to its end.
          await watch.waitForTick(
            (t) => t.announcedIds.includes("s-urgent"),
            "urgent steer announced beside flight",
          );
          expect(calls.filter((slug) => slug === "t2")).toEqual([]);
          t1Gate.release();
          pmGate.release();
          const result = await dispatched;
          expect(result.reason).toBe("drained");
          expect(causeText(result.cause)).toBe("steer: s-urgent marked urgent");
          expect(pm.count).toBe(1);
          expect(calls.filter((slug) => slug === "t2")).toEqual([]);
        } finally {
          pmGate.release();
          t1Gate.release();
        }
      },
    );
  });
});
