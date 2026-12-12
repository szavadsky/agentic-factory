/**
 * The PM concern route's mid-iteration triggers: the steer-debounce turn and
 * the blocking fast path run the wave-end stall route in concerns mode before
 * the wave ends, single flight, with the fold and duplicate rules enforced.
 */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { pollConcernTurn } from "../../src/kernel/dispatch-concerns.js";
import { holdsDir, readHolds } from "../../src/kernel/mailbox.js";
import { FOLD_VALIDITY_ASK } from "../../src/kernel/pm/concern-fold.js";
import {
  runStallPm,
  unmarkedConcerns,
  unmarkedDebts,
} from "../../src/kernel/pm.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import { noBound } from "../helpers/consult-bound.js";
import {
  CONCERN_ID,
  CONCERN_TEXT,
  pmRefusal,
  recordConcern,
  runConcernLadder,
  stallWithConcern,
} from "./concern-fixtures.js";
import { withFlow } from "./flow-harness.js";
import { task, waveDispatchState } from "./helpers.js";
import { cleanupFlowRepo, whenTurn, writeTask } from "./s2-helpers.js";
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

describe("fold into an in-flight task", () => {
  it("rejects the fold with the fold-pending rule named and rolls it back", async () => {
    const { repo, runtime, harness, state } = await stallWithConcern();
    try {
      let pmCalls = 0;
      let secondPrompt = "";
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          if (pmCalls === 1) {
            const file = path.join(runtime.store.tasksDir, "gamma.md");
            const current = parseTaskFile(
              fs.readFileSync(file, "utf8"),
              "gamma",
            );
            fs.writeFileSync(
              file,
              renderTaskFile({
                ...current,
                concerns: [CONCERN_ID],
                body: `${current.body}\n\nFolded ${CONCERN_ID}: ${CONCERN_TEXT}. ${FOLD_VALIDITY_ASK}.`,
              }),
              "utf8",
            );
          } else {
            secondPrompt = req.prompt;
            writeHold(runtime, CONCERN_ID, []);
          }
          ctx.writeOutcome(outcome({ summary: `pm rung ${pmCalls}` }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: [],
        cwd: runtime.paths.goalCheckout,
        running: new Set(["gamma"]),
      });
      expect(pmCalls).toBe(2);
      expect(secondPrompt).toContain("[pm/fold-pending]");
      const records = await runtime.store.listRecords();
      const rejection = records.find(
        (record) =>
          record.step === "pm-validate" &&
          record.cause?.detail.includes("fold-pending"),
      );
      expect(rejection?.cause?.detail).toContain("[pm/fold-pending]");
      const gamma = parseTaskFile(
        fs.readFileSync(path.join(runtime.store.tasksDir, "gamma.md"), "utf8"),
        "gamma",
      );
      expect(gamma.concerns ?? []).toEqual([]);
      // The accepted second rung forwarded the concern: its hold stands.
      expect(await unmarkedConcerns(runtime)).toEqual([]);
      expect(
        fs.existsSync(path.join(holdsDir(runtime.store), `${CONCERN_ID}.yaml`)),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});

const DEBT_TEXT = "tidy the local helper";

describe("explicit concern disposition", () => {
  it("refuses a concern hold naming a ghost task, drops the mark, then accepts the forward hold", async () => {
    const fixture = await stallWithConcern();
    const { repo, runtime } = fixture;
    try {
      const run = await runConcernLadder(fixture, (rt, rung) =>
        writeHold(rt, CONCERN_ID, rung === 1 ? ["ghost"] : []),
      );
      expect(run.calls).toBe(2);
      expect(run.markSurvived).toBe(false);
      expect(run.retryPrompt).toContain("unknown task(s): ghost");
      expect(await pmRefusal(runtime, "unknown task(s): ghost")).toContain(
        `concern ${CONCERN_ID} hold names unknown task(s): ghost`,
      );
      expect(run.result.left).toEqual(["alpha"]);
      expect(
        fs.existsSync(path.join(holdsDir(runtime.store), `${CONCERN_ID}.yaml`)),
      ).toBe(true);
      expect(await unmarkedConcerns(runtime)).toEqual([]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("refuses a listed concern left without a hold, then accepts the forwarded hold", async () => {
    const fixture = await stallWithConcern();
    const { repo, runtime } = fixture;
    try {
      const run = await runConcernLadder(fixture, (rt, rung) => {
        if (rung > 1) writeHold(rt, CONCERN_ID, []);
      });
      expect(run.calls).toBe(2);
      expect(run.retryPrompt).toContain(
        `concern ${CONCERN_ID} is left unjudged`,
      );
      expect(
        await pmRefusal(runtime, `concern ${CONCERN_ID} is left unjudged`),
      ).toContain(`concern ${CONCERN_ID} is left unjudged`);
      expect(run.result.left).toEqual(["alpha"]);
      expect(
        fs.existsSync(path.join(holdsDir(runtime.store), `${CONCERN_ID}.yaml`)),
      ).toBe(true);
      expect(await unmarkedConcerns(runtime)).toEqual([]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("refuses a listed debt without a hold, drops the rung's concern mark, then accepts both leave holds", async () => {
    const fixture = await stallWithConcern();
    const { repo, runtime } = fixture;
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
      const run = await runConcernLadder(fixture, (rt, rung) => {
        writeHold(rt, CONCERN_ID, []);
        if (rung > 1) writeHold(rt, debtId, []);
      });
      expect(run.calls).toBe(2);
      expect(run.markSurvived).toBe(false);
      expect(run.retryPrompt).toContain(`debt ${debtId} is left unjudged`);
      expect(
        await pmRefusal(runtime, `debt ${debtId} is left unjudged`),
      ).toContain(`debt ${debtId} is left unjudged`);
      expect(run.result.left).toEqual(["alpha"]);
      expect(
        fs.existsSync(path.join(holdsDir(runtime.store), `${CONCERN_ID}.yaml`)),
      ).toBe(true);
      expect(
        fs.existsSync(path.join(holdsDir(runtime.store), `${debtId}.yaml`)),
      ).toBe(true);
      expect(await unmarkedConcerns(runtime)).toEqual([]);
      expect(await unmarkedDebts(runtime)).toEqual([]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});

describe("single flight", () => {
  it("never runs a second concern turn while one is in flight", async () => {
    await withFlow({}, async ({ harness, runtime }) => {
      writePlan(runtime);
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await recordConcern(runtime, "beta");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let pmCalls = 0;
      harness.script(
        async (req, ctx) => {
          pmCalls += 1;
          await gate;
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
      // Default test debounce rounds to 0 ms, so the turn is due at once.
      const first = pollConcernTurn(state, snapshot, tasks, records);
      const second = await Promise.race([
        pollConcernTurn(state, snapshot, tasks, records),
        new Promise((resolve) => setTimeout(() => resolve("timeout"), 2_000)),
      ]);
      expect(second).toMatchObject({ ran: false });
      release();
      expect(await first).toMatchObject({ ran: true });
      expect(pmCalls).toBe(1);
    });
  }, 60_000);
});

/** Scripts implement (with a per-slug hook) and review for the dispatch tests. */
function scriptFlows(
  harness: FakeHarness,
  hooks: {
    betaGate?: Promise<void>;
    onImplement?: (slug: string) => void;
    alphaConcern?: { kind: string; calibration: string; text: string };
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
              calibration: "architect",
              text: CONCERN_TEXT,
            },
          },
          seen,
        );
        harness.script(
          (req, ctx) => {
            if (req.prompt.includes(CONCERN_TEXT)) {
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
                call.prompt.includes(CONCERN_TEXT),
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
              call.prompt.includes(CONCERN_TEXT),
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
  }, 60_000);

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
              calibration: "architect",
              text: CONCERN_TEXT,
            },
          },
          seen,
        );
        harness.script(
          (req, ctx) => {
            if (req.prompt.includes(CONCERN_TEXT)) {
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
  }, 60_000);
});
