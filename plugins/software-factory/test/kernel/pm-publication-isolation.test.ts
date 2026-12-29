/**
 * Publication isolation for tentative PM briefs and holds (item 47): while a
 * tracked boundary PM turn is in flight, admission dispatches only the
 * briefs and holds committed before the flight — a task the PM filed or
 * folded mid-flight never starts from the tentative file, a fold into a
 * task that started before the fold is rejected without losing the raise
 * or the started work, a failed rung rolls back only the writer's writes
 * before the repair rung, and an interrupted turn leaves no tentative
 * files behind. Accepted writes (brief + hold) appear together at
 * settlement. Closed forward-pointer aliases never judge or retire their
 * root; judging the root counts the whole forward chain as judged.
 */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { forwardConcernId } from "../../src/kernel/concern-identities.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import { FOLD_VALIDITY_ASK } from "../../src/kernel/pm/concern-fold.js";
import { concernsToJudge } from "../../src/kernel/pm/holds.js";
import type { KernelRuntime, TaskFile } from "../../src/kernel/types.js";
import { mergeScratchRoot } from "../../src/kernel/worktree.js";
import { noBound } from "../helpers/consult-bound.js";
import { makeTmp } from "../helpers/tmp.js";
import { CONCERN_ID, CONCERN_TEXT, recordRisk } from "./concern-fixtures.js";
import {
  OTHER_ID,
  OTHER_TEXT,
  RISK_ID,
  RISK_TEXT,
} from "./concern-gating-helpers.js";
import { withFlow } from "./flow-harness.js";
import { task } from "./helpers.js";
import {
  gatedImplement,
  makeGate,
  raiseBlockingConcern,
  waitUntil,
  waitUntilAsync,
} from "./pm-flight-helpers.js";
import { approver } from "./saga-helpers.js";
import { type FlowRepoOptions, whenTurn, writeTask } from "./s2-helpers.js";
import { writeHold, writePlan } from "./steer-holds-helpers.js";
import { makeTestEnv, outcome } from "./test-env.js";

const POOL_ONE: FlowRepoOptions = {
  semaphores: [
    { name: "overall", max: 5 },
    { name: "pool", max: 1 },
  ],
  limits: { overallSemaphore: "overall" },
  subscriptions: { implementer: "pool" },
};

/**
 * Waits until alpha's review is done and its merge has entered preparation
 * (where it blocks on the PM flight's integration lock). Waiting only for the
 * review record leaves the review turn's post-record commit and slot release
 * racing a subsequent rung rollback.
 */
async function waitForAlphaMergeQueued(runtime: KernelRuntime): Promise<void> {
  const scratchRoot = mergeScratchRoot(runtime);
  expect(
    await waitUntilAsync(
      async () =>
        fs.existsSync(scratchRoot) &&
        (await runtime.store.listRecords()).some(
          (record) =>
            record.slug === "alpha" &&
            record.step === "review" &&
            record.outcome?.ending?.ending === "integrate",
        ),
      60_000,
    ),
  ).toBe(true);
}

/** A valid fold of the fast-path concern into `base`: citation plus brief text. */
function withFold(base: TaskFile): TaskFile {
  return {
    ...base,
    concerns: [CONCERN_ID],
    body: `${base.body}\n\nFolded ${CONCERN_ID}: ${CONCERN_TEXT}. ${FOLD_VALIDITY_ASK}.`,
  };
}

function holdFile(runtime: KernelRuntime, id: string): string {
  return path.join(holdsDir(runtime.store), `${id}.yaml`);
}

function writeMilestonePlan(runtime: KernelRuntime): void {
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "plan.md"),
    "# Plan\n\n## m1 — Window work\n\nDone when the files land.\n\n## alpha\nCreate alpha.txt.\n\n## beta\nCreate beta.txt after alpha.\n",
    "utf8",
  );
}

function taskText(texts: ReadonlyMap<string, string>, slug: string): string {
  return texts.get(slug) ?? "";
}

describe("PM publication isolation", () => {
  it("never starts a tentatively filed or folded task during the flight; accepted brief and hold appear together at settlement", async () => {
    await withFlow(POOL_ONE, async ({ harness, runtime }) => {
      writeMilestonePlan(runtime);
      for (const slug of ["alpha", "beta", "gamma"])
        await writeTask(runtime, task(slug, { scope: [`${slug}.txt`] }));
      await raiseBlockingConcern(runtime);
      await recordRisk(runtime, "anchor", OTHER_TEXT);
      const gamma = task("gamma", { scope: ["gamma.txt"] });
      const fresh = task("fresh", {
        scope: ["fresh.txt"],
        source: "concern: 1",
        milestone: "m1",
        concerns: [CONCERN_ID],
        body: `Do it.\nDone when: it works.\n\n${CONCERN_TEXT}. ${FOLD_VALIDITY_ASK}.`,
      });
      const holdGate = makeGate();
      const pm = { count: 0, wrote: false };
      harness.script(
        async (req, ctx) => {
          pm.count += 1;
          await writeTask(runtime, fresh);
          await writeTask(runtime, withFold(gamma));
          writeHold(runtime, OTHER_ID, ["beta"]);
          pm.wrote = true;
          await holdGate.promise;
          ctx.writeOutcome(outcome({ summary: "judged the concern" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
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
          await waitUntil(() => pm.count === 1 && active.has("alpha"), 60_000),
        ).toBe(true);
        // The PM writes its filed task, folded brief and hold, then pauses
        // before its outcome. Alpha finishing frees the pool permit, so
        // admission passes run beside the flight — neither tentative task
        // may start from those files.
        expect(
          await waitUntil(() => pm.wrote && active.has("alpha"), 60_000),
        ).toBe(true);
        alphaGate.release();
        await waitForAlphaMergeQueued(runtime);
        expect(calls).not.toContain("fresh");
        expect(calls).not.toContain("beta");
        expect(calls).not.toContain("gamma");
        expect(pm.count).toBe(1);
        // Acceptance publishes brief and hold together: the filed task
        // and the folded gamma start, the held beta never does.
        holdGate.release();
        expect(
          await waitUntil(
            () => calls.includes("fresh") && calls.includes("gamma"),
            60_000,
          ),
        ).toBe(true);
        expect((await dispatched).reason).toBe("boundary");
        expect(calls).not.toContain("beta");
        const gammaText = taskText(await runtime.store.tasks.texts(), "gamma");
        const betaText = taskText(await runtime.store.tasks.texts(), "beta");
        expect(gammaText).toContain(CONCERN_ID);
        expect(betaText).not.toContain(CONCERN_ID);
        expect(fs.existsSync(holdFile(runtime, OTHER_ID))).toBe(true);
      } finally {
        holdGate.release();
        alphaGate.release();
      }
    });
  });

  it("rejects a fold into a task started during the flight without losing the raise or the started work", async () => {
    await withFlow(
      {
        semaphores: [{ name: "overall", max: 5 }],
        limits: { overallSemaphore: "overall" },
      },
      async ({ harness, runtime }) => {
        writePlan(runtime);
        const beta = task("beta", { scope: ["beta.txt"] });
        await writeTask(runtime, beta);
        await raiseBlockingConcern(runtime);
        const pmGate = makeGate();
        const pm = { count: 0 };
        harness.script(
          async (req, ctx) => {
            pm.count += 1;
            await pmGate.promise;
            await writeTask(runtime, withFold(beta));
            ctx.writeOutcome(outcome({ summary: "folded the concern" }));
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "pm" }), fallback: true },
        );
        const betaGate = makeGate();
        const gates = new Map([["beta", betaGate]]);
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
            await waitUntil(() => pm.count === 1 && active.has("beta"), 60_000),
          ).toBe(true);
          // Beta started on its committed brief before the fold landed.
          // Every rung's fold is refused; the repair rungs prove the raise
          // survived rejection by being judged again.
          pmGate.release();
          expect(await waitUntil(() => pm.count >= 2, 60_000)).toBe(true);
          expect(
            await waitUntilAsync(
              async () =>
                (await runtime.store.listRecords()).some(
                  (record) =>
                    record.step === "stall-routes" && record.ok === false,
                ),
              60_000,
            ),
          ).toBe(true);
          betaGate.release();
          expect((await dispatched).reason).toBe("boundary");
          expect(calls).toContain("beta");
          const betaText = taskText(await runtime.store.tasks.texts(), "beta");
          expect(betaText).not.toContain(CONCERN_ID);
          expect(fs.existsSync(holdFile(runtime, CONCERN_ID))).toBe(false);
          const records = await runtime.store.listRecords();
          expect(
            concernsToJudge(records, new Set()).map((concern) => concern.id),
          ).toContain(CONCERN_ID);
          expect(
            records.some(
              (record) =>
                record.slug === "beta" &&
                record.step === "implement" &&
                record.outcome?.ending?.ending === "integrate",
            ),
          ).toBe(true);
        } finally {
          pmGate.release();
          betaGate.release();
        }
      },
    );
  });

  it("rolls back a failed rung's fold, accepts the repair rung, and starts the task only after acceptance", async () => {
    await withFlow(POOL_ONE, async ({ harness, runtime }) => {
      writePlan(runtime);
      for (const slug of ["alpha", "beta"])
        await writeTask(runtime, task(slug, { scope: [`${slug}.txt`] }));
      await raiseBlockingConcern(runtime);
      const beta = task("beta", { scope: ["beta.txt"] });
      const invalidFold: TaskFile = {
        ...withFold(beta),
        title: "rewritten by the PM",
      };
      const gate1 = makeGate();
      const gate2 = makeGate();
      const pm = { count: 0, wroteInvalid: false, wroteValid: false };
      harness.script(
        async (req, ctx) => {
          pm.count += 1;
          if (pm.count === 1) {
            await writeTask(runtime, invalidFold);
            pm.wroteInvalid = true;
            await gate1.promise;
          } else {
            await writeTask(runtime, withFold(beta));
            pm.wroteValid = true;
            if (pm.count === 2) await gate2.promise;
          }
          ctx.writeOutcome(outcome({ summary: "folded the concern" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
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
          await waitUntil(() => pm.wroteInvalid && active.has("alpha"), 60_000),
        ).toBe(true);
        // Freeing the pool beside the failed rung's tentative brief must
        // not start beta on it.
        alphaGate.release();
        // A task turn ending between the rung-1 rollback and the repair write
        // runs an admission pass that may rightly start beta on its committed
        // brief. Wait until alpha's review has settled and its merge is queued
        // behind the flight's integration lock before releasing rung 1.
        await waitForAlphaMergeQueued(runtime);
        expect(calls).not.toContain("beta");
        gate1.release();
        expect(await waitUntil(() => pm.wroteValid, 60_000)).toBe(true);
        expect(calls).not.toContain("beta");
        gate2.release();
        expect(await waitUntil(() => calls.includes("beta"), 60_000)).toBe(
          true,
        );
        expect((await dispatched).reason).toBe("boundary");
        expect(pm.count).toBe(2);
        const betaText = taskText(await runtime.store.tasks.texts(), "beta");
        expect(betaText).toContain(CONCERN_ID);
        expect(betaText).not.toContain("rewritten by the PM");
      } finally {
        gate1.release();
        gate2.release();
        alphaGate.release();
      }
    });
  });

  it("leaves no tentative files behind when the PM turn is interrupted by a throw", async () => {
    await withFlow(POOL_ONE, async ({ harness, runtime }) => {
      writeMilestonePlan(runtime);
      for (const slug of ["alpha", "beta"])
        await writeTask(runtime, task(slug, { scope: [`${slug}.txt`] }));
      await raiseBlockingConcern(runtime);
      const betaBefore = taskText(await runtime.store.tasks.texts(), "beta");
      const fresh = task("fresh", {
        scope: ["fresh.txt"],
        source: "concern: 1",
        milestone: "m1",
        concerns: [CONCERN_ID],
        body: `Do it.\nDone when: it works.\n\n${CONCERN_TEXT}. ${FOLD_VALIDITY_ASK}.`,
      });
      const gate = makeGate();
      const pm = { count: 0, wrote: false };
      harness.script(
        async () => {
          pm.count += 1;
          await gate.promise;
          await writeTask(runtime, fresh);
          pm.wrote = true;
          throw new Error("pm boom");
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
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
          await waitUntil(() => pm.count === 1 && active.has("alpha"), 60_000),
        ).toBe(true);
        gate.release();
        expect(await waitUntil(() => pm.wrote, 60_000)).toBe(true);
        // The interrupted turn's filed task is rolled back, never started;
        // the untouched brief stands byte for byte.
        expect(
          await waitUntilAsync(
            async () => !(await runtime.store.tasks.texts()).has("fresh"),
            60_000,
          ),
        ).toBe(true);
        alphaGate.release();
        await dispatched;
        expect(calls).not.toContain("fresh");
        const texts = await runtime.store.tasks.texts();
        expect(texts.has("fresh")).toBe(false);
        expect(taskText(texts, "beta")).toBe(betaBefore);
      } finally {
        gate.release();
        alphaGate.release();
      }
    });
  });
});

describe("PM publication alias batch", () => {
  it("keeps a closed forward-pointer alias from judging its root, while judging the root covers the chain", async () => {
    const runtime = makeTestEnv(makeTmp("factory-pm-publication-"), {
      fake: new FakeHarness({ id: "fake" }),
      aliases: {
        implementer: { harness: "fake", model: "fake-impl" },
        reviewer: { harness: "fake", model: "fake-review" },
      },
    });
    await runtime.store.ensureLayout();
    await runtime.store.appendRecord(
      { iteration: 1, step: "implement", round: 1, actor: "agent" },
      {
        ok: true,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "raised a risk",
          concerns: [{ kind: "risk", text: RISK_TEXT }],
        }),
      },
    );
    await runtime.store.appendRecord(
      { iteration: 1, step: "pm", round: 1, actor: "agent" },
      {
        ok: true,
        outcome: outcome({
          summary: "forwarded the root concern",
          forward: [RISK_ID],
        }),
      },
    );
    const records = await runtime.store.listRecords();
    const forwardId = forwardConcernId(RISK_ID);
    const listed = (judged: ReadonlySet<string>): string[] =>
      concernsToJudge(records, judged, []).map((concern) => concern.id);
    // The root's own mark judges the whole chain: no repeat batch.
    expect(listed(new Set([RISK_ID]))).not.toContain(RISK_ID);
    expect(listed(new Set([RISK_ID]))).not.toContain(forwardId);
    // The closed pointer's mark alone never retires the root: the root is
    // still listed for judgement, the pointer itself is not repeated.
    expect(listed(new Set([forwardId]))).toContain(RISK_ID);
    expect(listed(new Set([forwardId]))).not.toContain(forwardId);
  });
});
