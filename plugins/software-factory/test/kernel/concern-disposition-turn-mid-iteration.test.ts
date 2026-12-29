/**
 * Mid-iteration PM concern triggers: a concern is disposed after the steer
 * debounce holds or at once on the blocking fast path, and background
 * concern turns admit ready work without starving it. Capacity scheduling
 * lives in concern-disposition-turn-capacity.test.ts; fold, batch and
 * single-flight rules live in concern-disposition-turn.test.ts.
 */

import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  type FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import * as dispatchPmTurn from "../../src/kernel/dispatch-pm-turn.js";
import { holdsDir, readHolds } from "../../src/kernel/mailbox.js";
import { noBound } from "../helpers/consult-bound.js";
import { CONCERN_ID, CONCERN_TEXT, recordRisk } from "./concern-fixtures.js";
import { withFlow } from "./flow-harness.js";
import { task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { scriptWork, whenTurn, writeTask } from "./s2-helpers.js";
import { approver } from "./saga-helpers.js";
import { writeHold, writePlan } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";

/** Polls until `ready` holds or the budget runs out; returns whether it did. */
async function waitUntil(
  ready: () => boolean,
  budgetMs = 15_000,
): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (ready()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return ready();
}

/** Scripts implement (with a per-slug hook) and review for the dispatch tests. */
function scriptFlows(
  harness: FakeHarness,
  hooks: {
    betaGate?: Promise<void>;
    onImplement?: (slug: string) => void;
    alphaConcern?: { kind: string; text: string };
  },
  seen: { betaStarted: boolean; betaDone: boolean; gammaStarted: boolean },
): void {
  harness.script(
    async (req, ctx) => {
      const slug = path.basename(req.cwd!);
      if (slug === "beta") {
        seen.betaStarted = true;
        await hooks.betaGate;
        seen.betaDone = true;
      }
      if (slug === "gamma") seen.gammaStarted = true;
      hooks.onImplement?.(slug);
      fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), `${slug}\n`, "utf8");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: `${slug} implemented`,
          changeSummary: `add ${slug}.txt`,
          ...(slug === "alpha" && hooks.alphaConcern
            ? { concerns: [hooks.alphaConcern] }
            : {}),
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "implement" }), fallback: true },
  );
  harness.script(approver("approved"), {
    when: whenTurn({ step: "review" }),
    fallback: true,
  });
}

describe("mid-iteration concern disposition", () => {
  it("disposes a concern after the steer debounce holds, before wave end", async () => {
    const DEBOUNCE_MS = 1_000;
    await withFlow(
      {
        semaphores: [{ name: "overall", max: 4 }],
        limits: { steerDebounceSeconds: DEBOUNCE_MS / 1000 },
      },
      async ({ harness, runtime }) => {
        writePlan(runtime);
        await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
        await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
        await writeTask(
          runtime,
          task("gamma", { scope: ["gamma.txt"], deps: ["beta"] }),
        );
        let fakeNow = Date.now();
        const startedAt = fakeNow;
        const fakeSleep = async (ms: number): Promise<void> => {
          fakeNow += ms;
        };
        let releaseBeta!: () => void;
        const betaGate = new Promise<void>((resolve) => {
          releaseBeta = resolve;
        });
        const seen = {
          betaStarted: false,
          betaDone: false,
          gammaStarted: false,
        };
        let pmSawBetaRunning = false;
        let pmElapsed = -1;
        scriptFlows(
          harness,
          {
            betaGate,
            alphaConcern: {
              kind: "risk",
              text: CONCERN_TEXT,
            },
          },
          seen,
        );
        harness.script(
          (req, ctx) => {
            if (promptWithFolder(req).includes(CONCERN_TEXT)) {
              pmSawBetaRunning = seen.betaStarted && !seen.betaDone;
              pmElapsed = fakeNow - startedAt;
              writeHold(runtime, CONCERN_ID, []);
            }
            ctx.writeOutcome(outcome({ summary: "concern turn" }));
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "pm" }), fallback: true },
        );

        try {
          const dispatched = runDispatch(runtime, {
            ...noBound,
            iteration: 1,
            seenSteers: [],
            steerWatchTickMs: 20,
            now: () => fakeNow,
            sleep: fakeSleep,
          });
          const turned = await waitUntil(() =>
            harness.calls.some(
              (call) =>
                fakeTurnIdentity(call).step === "pm" &&
                promptWithFolder(call).includes(CONCERN_TEXT),
            ),
          );
          expect(turned).toBe(true);
          expect(pmSawBetaRunning).toBe(true);
          expect(pmElapsed).toBeGreaterThanOrEqual(DEBOUNCE_MS);
          expect(seen.betaDone).toBe(false);
          releaseBeta();
          const result = await dispatched;
          expect(result.reason).toBe("boundary");
          const concernPmTurns = harness.calls.filter(
            (call) =>
              fakeTurnIdentity(call).step === "pm" &&
              promptWithFolder(call).includes(CONCERN_TEXT),
          );
          expect(concernPmTurns).toHaveLength(1);
          const records = await runtime.store.listRecords();
          const tasks = await runtime.store.listTasks();
          const { dispositions } = deriveConcerns(records, {
            tasks,
            holds: (await readHolds(runtime.store)).holds,
          });
          expect(dispositions.get(CONCERN_ID)?.kind).toBe("architect");
          expect(
            fs.existsSync(
              path.join(holdsDir(runtime.store), `${CONCERN_ID}.yaml`),
            ),
          ).toBe(true);
        } finally {
          releaseBeta();
        }
      },
    );
  });

  it("decides a blocking concern at once on the fast path, debounce notwithstanding", async () => {
    await withFlow(
      {
        semaphores: [{ name: "overall", max: 4 }],
        limits: { steerDebounceSeconds: 3_600 },
      },
      async ({ harness, runtime }) => {
        writePlan(runtime);
        await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
        await writeTask(
          runtime,
          task("gamma", { scope: ["gamma.txt"], deps: ["alpha"] }),
        );
        const fakeNow = Date.now();
        const startedAt = fakeNow;
        const frozenSleep = async (): Promise<void> => {};
        const seen = {
          betaStarted: false,
          betaDone: false,
          gammaStarted: false,
        };
        let pmBeforeGamma = false;
        let pmElapsed = -1;
        scriptFlows(
          harness,
          {
            alphaConcern: {
              kind: "risk",
              text: CONCERN_TEXT,
            },
          },
          seen,
        );
        harness.script(
          (req, ctx) => {
            if (promptWithFolder(req).includes(CONCERN_TEXT)) {
              pmBeforeGamma = !seen.gammaStarted;
              pmElapsed = fakeNow - startedAt;
              writeHold(runtime, CONCERN_ID, []);
            }
            ctx.writeOutcome(outcome({ summary: "concern turn" }));
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "pm" }), fallback: true },
        );

        const result = await runDispatch(runtime, {
          ...noBound,
          iteration: 1,
          seenSteers: [],
          steerWatchTickMs: 20,
          now: () => fakeNow,
          sleep: frozenSleep,
        });
        expect(result.reason).toBe("boundary");
        expect(pmBeforeGamma).toBe(true);
        expect(pmElapsed).toBeLessThan(3_600_000);
        expect(seen.gammaStarted).toBe(true);
        const records = await runtime.store.listRecords();
        const tasks = await runtime.store.listTasks();
        const { dispositions } = deriveConcerns(records, {
          tasks,
          holds: (await readHolds(runtime.store)).holds,
        });
        expect(dispositions.get(CONCERN_ID)?.kind).toBe("architect");
      },
    );
  });
});

describe("background concern PM turns", () => {
  it("keeps admitting ready tasks up to all-turns while a fast-path concern turn is pending", async () => {
    await withFlow(
      {
        semaphores: [{ name: "all-turns", max: 5 }],
        limits: { overallSemaphore: "all-turns" },
      },
      async ({ harness, runtime }) => {
        writePlan(runtime);
        const slugs = ["t1", "t2", "t3", "t4", "t5"];
        for (const slug of slugs)
          await writeTask(runtime, task(slug, { scope: [`${slug}.txt`] }));
        // A pending dependent names the raising slug, making the concern a
        // blocking fast-path concern even while ready work fills capacity.
        await writeTask(runtime, task("blocked", { deps: ["anchor"] }));
        await recordRisk(runtime, "anchor", CONCERN_TEXT);
        let releasePm!: () => void;
        const pmGate = new Promise<void>((resolve) => {
          releasePm = resolve;
        });
        let releaseTasks!: () => void;
        const taskGate = new Promise<void>((resolve) => {
          releaseTasks = resolve;
        });
        let pmCalls = 0;
        const active = new Set<string>();
        harness.script(
          async (req, ctx) => {
            pmCalls += 1;
            await pmGate;
            writeHold(runtime, CONCERN_ID, []);
            ctx.writeOutcome(outcome({ summary: "forwarded the concern" }));
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "pm" }) },
        );
        harness.script(
          async (req, ctx) => {
            const slug = path.basename(req.cwd!);
            active.add(slug);
            await taskGate;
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
          { when: whenTurn({ step: "implement" }), fallback: true },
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
            await waitUntil(
              () => active.size === slugs.length && pmCalls === 1,
              45_000,
            ),
          ).toBe(true);
          expect([...active].sort()).toEqual(slugs);
          expect(pmCalls).toBe(1);
          releasePm();
          releaseTasks();
          const result = await dispatched;
          expect(result.reason).toBe("boundary");
          expect(pmCalls).toBe(1);
        } finally {
          releasePm();
          releaseTasks();
        }
      },
    );
  });
});

describe("background concern PM turns at wave end", () => {
  it("waits for a pending fast-path concern turn before finishing the wave", async () => {
    await withFlow({}, async ({ harness, runtime }) => {
      writePlan(runtime);
      await writeTask(runtime, task("probe", { kind: "spike", flow: "spike" }));
      const upscopeText = "the probe must decide this direction";
      const upscopeId = recordedConcernId({
        kind: "upscope",
        text: upscopeText,
      });
      await runtime.store.appendRecord(
        {
          iteration: 1,
          step: "implement",
          round: 1,
          actor: "agent",
          slug: "anchor",
        },
        {
          ok: true,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "raised an upscope concern",
            concerns: [
              {
                kind: "upscope",
                text: upscopeText,
              },
            ],
            forward: [],
          }),
        },
      );
      let releasePm!: () => void;
      const pmGate = new Promise<void>((resolve) => {
        releasePm = resolve;
      });
      let pmCalls = 0;
      harness.script(
        async (req, ctx) => {
          pmCalls += 1;
          await pmGate;
          writeHold(runtime, upscopeId, []);
          ctx.writeOutcome(outcome({ summary: "forwarded the upscope" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      scriptWork(harness);
      let awaitingPm = false;
      const origAwaitPmTurn = dispatchPmTurn.awaitPmTurn;
      const awaitSpy = spyOn(dispatchPmTurn, "awaitPmTurn").mockImplementation(
        async (state) => {
          awaitingPm = true;
          return origAwaitPmTurn(state);
        },
      );
      try {
        let returned = false;
        const dispatched = runDispatch(runtime, {
          ...noBound,
          iteration: 1,
          seenSteers: [],
          steerWatchTickMs: 20,
        }).then((result) => {
          returned = true;
          return result;
        });
        const deadline = Date.now() + 30_000;
        let finished = false;
        while (Date.now() < deadline && !(finished && awaitingPm)) {
          const state = derive(
            await runtime.store.listTasks(),
            await runtime.store.listRecords(),
            runtime.configs.process.flows,
          );
          finished = state.tasks.probe?.status === "finished";
          if (!(finished && awaitingPm))
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(finished).toBe(true);
        expect(awaitingPm).toBe(true);
        expect(returned).toBe(false);
        expect(pmCalls).toBe(1);
        releasePm();
        expect((await dispatched).reason).toBe("boundary");
        expect(pmCalls).toBe(1);
      } finally {
        awaitSpy.mockRestore();
        releasePm();
      }
    });
  });
});
