import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { causeText, task } from "./helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import {
  DEFAULT_ALIASES,
  cleanupFlowRepo,
  makeRuntime,
  scriptDecider,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function implementRecord(
  records: readonly StepRecord[],
  slug: string,
): StepRecord {
  const record = records.find(
    (entry) => entry.slug === slug && entry.step === "implement",
  );
  expect(record).toBeDefined();
  return record!;
}

/** The record's commit carries `file` with `content`, and the worktree is clean. */
function expectCommitted(
  record: StepRecord,
  worktree: string,
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  file: string,
  content: string,
): void {
  expect(record.commit).toBeDefined();
  expect(
    repo
      .git(["show", `${record.commit}:${file}`], { cwd: worktree })
      .stdout.trim(),
  ).toBe(content.trim());
  expect(repo.git(["status", "--porcelain"], { cwd: worktree }).stdout).toBe(
    "",
  );
}

describe("every turn end commits its worktree", () => {
  it.skipIf(process.platform === "win32")(
    "a timed-out turn commits once its orphan is reaped; the retry sees its files",
    async () => {
      const { repo, goal } = setupFlowRepo({
        aliases: {
          ...DEFAULT_ALIASES,
          implementer: {
            harness: "fake",
            model: "fake-impl",
            timeouts: { abortMs: 600 },
          },
        },
      });
      try {
        const harness = new FakeHarness({ id: "fake" });
        const seen: { worktree?: string; retrySaw?: string } = {};
        const isImplement = whenTurn({ slug: "task", step: "implement" });
        harness.script(
          (req, ctx) => {
            seen.retrySaw = fs.readFileSync(
              path.join(req.cwd!, "timed.txt"),
              "utf8",
            );
            ctx.writeOutcome(
              outcome({
                summary: "finished after timeout",
                changeSummary: "add timed.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: isImplement, fallback: true },
        );
        // The first implement turn is an orphan: it runs on past its abort,
        // writes late and never delivers an outcome (a delivered one is
        // accepted despite the timeout, so no retry would run). The fake's own
        // turns end on abort, so this one is served outside it. The settle
        // grace timer outlasts the sleep under any load.
        const fakeTurn = harness.turn.bind(harness);
        harness.turn = async (req) => {
          if (seen.worktree !== undefined || !isImplement(req))
            return fakeTurn(req);
          seen.worktree = req.cwd!;
          await new Promise((resolve) =>
            req.signal!.addEventListener("abort", resolve, { once: true }),
          );
          await sleep(1200);
          fs.writeFileSync(
            path.join(req.cwd!, "timed.txt"),
            "timeout-work\n",
            "utf8",
          );
          return fakeTurnResult(req);
        };
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                summary: "approved",
                verdict: "approve",
                changeSummary: "add timed.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "task", step: "review" }), fallback: true },
        );
        const runtime = await makeRuntime(repo, goal, { fake: harness });
        await writeTask(runtime, task("task", { scope: ["timed.txt"] }));

        await runDispatch(runtime, { ...noBound, iteration: 1 });
        const first = await runtime.store.listRecords();
        const timedOut = implementRecord(first, "task");
        expect(timedOut.stop).toMatchObject({
          kind: "infra",
          cause: "timeout",
        });
        expectCommitted(
          timedOut,
          seen.worktree!,
          repo,
          "timed.txt",
          "timeout-work\n",
        );

        // Infra backoff may defer the retry across dispatches.
        for (const iteration of [2, 3, 4]) {
          await runDispatch(runtime, { ...noBound, iteration });
          if (seen.retrySaw !== undefined) break;
        }
        expect(seen.retrySaw).toBe("timeout-work\n");
        const records = await runtime.store.listRecords();
        const state = derive(
          await runtime.store.listTasks(),
          records,
          runtime.configs.process.flows,
        );
        expect(state.tasks.task!.status).toBe("merged");
      } finally {
        cleanupFlowRepo(repo);
      }
    },
    120_000,
  );

  it.skipIf(process.platform === "win32")(
    "a failed turn commits its files and leaves a clean tree",
    async () => {
      let worktree = "";
      await runDispatchScenario({
        tasks: [task("task", { scope: ["task.txt"], repairTurns: 0 })],
        script: (harness) => {
          harness.script((req) => {
            worktree = req.cwd!;
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "work\n", "utf8");
            return fakeTurnResult(req, { text: "nothing" });
          });
          scriptStallLeave(harness, ["task"]);
          harness.script((req) => {
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "work\n", "utf8");
            return fakeTurnResult(req, { text: "still nothing" });
          });
        },
        assert: ({ records, state, repo }) => {
          expect(state.tasks.task!.status).toBe("parked");
          const record = implementRecord(records, "task");
          expect(record.commit).toBeDefined();
          expect(
            repo
              .git(["show", `${record.commit}:task.txt`], { cwd: worktree })
              .stdout.trim(),
          ).toBe("work");
          expect(
            repo.git(["status", "--porcelain"], { cwd: worktree }).stdout,
          ).toBe("");
        },
      });
    },
    60_000,
  );

  it.skipIf(process.platform === "win32")(
    "a breaching turn commits its worktree files before the decider rejects it",
    async () => {
      let worktree = "";
      await runDispatchScenario({
        tasks: [task("task", { scope: ["task.txt"] })],
        script: (harness, { repo, checkout }) => {
          harness.script((req, ctx) => {
            worktree = req.cwd!;
            fs.writeFileSync(path.join(checkout, "OUTSIDE.txt"), "rogue\n");
            repo.git(["checkout", "-b", "rogue"], { cwd: req.cwd! });
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
            ctx.writeOutcome(
              outcome({
                summary: "implemented",
                changeSummary: "add task.txt",
              }),
            );
            return fakeTurnResult(req);
          });
          scriptDecider(harness, {
            verdict: "reject",
            summary: "rogue branch stands",
          });
          scriptStallLeave(harness, ["task"]);
        },
        assert: ({ records, state, repo }) => {
          expect(state.tasks.task!.status).toBe("parked");
          expect(causeText(state.tasks.task!.cause)).toContain("containment:");
          const record = implementRecord(records, "task");
          expect(record.ok).toBe(false);
          expect(record.commit).toBeDefined();
          expect(
            repo
              .git(["show", `${record.commit}:task.txt`], { cwd: worktree })
              .stdout.trim(),
          ).toBe("task");
          expect(
            repo.git(["status", "--porcelain"], { cwd: worktree }).stdout,
          ).toBe("");
        },
      });
    },
    60_000,
  );
});
