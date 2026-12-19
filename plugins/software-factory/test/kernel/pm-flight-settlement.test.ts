/**
 * The settlement fence in `admitWave`: a PM turn that settles while a wave
 * is parked inside an awaited terminal admission must stop the rest of
 * that wave — the next candidate is re-read fresh (and refused when the
 * settlement held it), and a PM error settling mid-wave is accounted
 * exactly once at the loop top. Both cases fail with the fence disabled:
 * the held candidate starts from the stale pass snapshot.
 */

import { describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { integrationExclusive } from "../../src/kernel/integration-lock.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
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
  type Gate,
  waitUntil,
  waitUntilAsync,
} from "./pm-flight-helpers.js";

/**
 * Seeds a finished spike: an `implement` record marked done and a `review`
 * record approving it, both carrying an outcome.
 */
async function seedFinishedSpike(
  runtime: KernelRuntime,
  slug: string,
): Promise<void> {
  await runtime.store.appendRecord(
    {
      iteration: 1,
      slug,
      step: "implement",
      round: 1,
      actor: "agent",
      alias: "researcher",
      model: { id: "fake-researcher" },
    },
    {
      stop: { kind: "done" },
      outcome: outcome({
        summary: `${slug} spiked`,
        changeSummary: "spike report",
      }),
    },
  );
  await runtime.store.appendRecord(
    {
      iteration: 1,
      slug,
      step: "review",
      round: 1,
      actor: "agent",
      alias: "reviewer",
      model: { id: "fake-reviewer" },
    },
    {
      stop: { kind: "done" },
      outcome: outcome({
        summary: "approved",
        verdict: "approve",
        changeSummary: "approved",
      }),
    },
  );
}

/**
 * Wraps `store.appendRecord` so `slug`'s finish append parks on `gate`
 * (signalling `entered` first), holding the wave inside the awaited
 * terminal admission.
 */
function gateFinishAppend(
  runtime: KernelRuntime,
  slug: string,
  gate: Gate,
  entered: { value: boolean },
): void {
  const original = runtime.store.appendRecord.bind(runtime.store);
  runtime.store.appendRecord = async (meta, end) => {
    if (meta.step === "finish" && meta.slug === slug) {
      entered.value = true;
      await gate.promise;
    }
    return original(meta, end);
  };
}

describe("PM settlement fence", () => {
  it("refuses the settlement-held candidate from the wave that raced settlement", async () => {
    await withFlow(
      {
        semaphores: [{ name: "overall", max: 5 }],
        limits: { overallSemaphore: "overall" },
      },
      async ({ harness, runtime }) => {
        writePlan(runtime);
        await writeTask(
          runtime,
          task("alpha", { kind: "spike", flow: "spike" }),
        );
        await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
        await raiseBlockingConcern(runtime);
        await seedFinishedSpike(runtime, "alpha");
        const pmGate = makeGate();
        const pm = scriptGatedPm(harness, pmGate, () =>
          writeHold(runtime, CONCERN_ID, ["beta"]),
        );
        const finishGate = makeGate();
        const finishEntered = { value: false };
        gateFinishAppend(runtime, "alpha", finishGate, finishEntered);
        const calls: string[] = [];
        harness.script(gatedImplement(new Map(), new Set(), calls), {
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
          // Alpha's terminal finish admission parks the wave with beta next.
          expect(
            await waitUntil(
              () => pm.count === 1 && finishEntered.value,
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
          await integrationExclusive(runtime, async () => {});
          // Holds reload inside turn work completes before settled flag
          // while wave parked.
          await sleep(10_000);
          finishGate.release();
          expect((await dispatched).reason).toBe("boundary");
          expect(pm.count).toBe(1);
          expect(calls.filter((slug) => slug === "beta")).toEqual([]);
        } finally {
          pmGate.release();
          finishGate.release();
        }
      },
    );
  }, 240_000);

  it("accounts a PM error settling mid-wave once and starts nothing from the stale pass", async () => {
    await withFlow(
      {
        semaphores: [{ name: "overall", max: 5 }],
        limits: { overallSemaphore: "overall" },
      },
      async ({ harness, runtime }) => {
        writePlan(runtime);
        await writeTask(
          runtime,
          task("alpha", { kind: "spike", flow: "spike" }),
        );
        await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
        await raiseBlockingConcern(runtime);
        await seedFinishedSpike(runtime, "alpha");
        const pmGate = makeGate();
        const pm = scriptGatedPm(harness, pmGate, () => {
          throw new Error("pm settle boom");
        });
        const finishGate = makeGate();
        const finishEntered = { value: false };
        gateFinishAppend(runtime, "alpha", finishGate, finishEntered);
        const calls: string[] = [];
        harness.script(gatedImplement(new Map(), new Set(), calls), {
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
              () => pm.count === 1 && finishEntered.value,
              60_000,
            ),
          ).toBe(true);
          pmGate.release();
          await integrationExclusive(runtime, async () => {});
          await sleep(5_000);
          finishGate.release();
          const result = await dispatched;
          expect(result.reason).toBe("infra");
          expect(causeText(result.cause)).toContain("pm settle boom");
          expect(calls.filter((slug) => slug === "beta")).toEqual([]);
        } finally {
          pmGate.release();
          finishGate.release();
        }
      },
    );
  }, 240_000);
});
