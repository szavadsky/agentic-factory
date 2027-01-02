import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type FakeHarness,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import { causeText, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptConfirmStopping,
  whenTurn,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { ALPHA_BODY, pmCalls, stallSetup } from "./stall-pm-helpers.js";
import { holdOpenConcerns } from "./stall-helpers.js";
import { outcome } from "./test-env.js";

async function startsAmendedTaskFreshWhenParkKeptPart1(
  goal: string,
  harness: FakeHarness,
  ALPHA_BODY: "Write alpha.txt.\nDone when: alpha.txt holds alpha.",
  repo: ReturnType<typeof stallSetup>["repo"],
) {
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await runtime.store.writeTask(
    task("alpha", {
      scope: ["alpha.txt"],
      flow: "no-such-flow",
      body: ALPHA_BODY,
    }),
  );

  return { runtime };
}

async function startsAmendedTaskFreshWhenParkKeptPart2(
  harness: FakeHarness,
  repo: ReturnType<typeof stallSetup>["repo"],
  scope: Awaited<ReturnType<typeof startsAmendedTaskFreshWhenParkKeptPart1>>,
) {
  const { runtime } = scope;
  harness.script(
    async (req, ctx) => {
      await holdOpenConcerns(runtime);
      // The park never dispatched a turn, so there is no branch to keep.
      expect(
        repo.git(
          ["rev-parse", "--verify", "refs/heads/factory-task/demo/alpha"],
          {
            allowFail: true,
          },
        ).code,
      ).not.toBe(0);
      const file = path.join(runtime.store.tasksDir, "alpha.md");
      const current = parseTaskFile(fs.readFileSync(file, "utf8"), "alpha");
      fs.writeFileSync(
        file,
        renderTaskFile({
          ...current,
          flow: "just-implement",
          revision: 1,
          body: "Retry on a real flow.\nDone when: alpha.txt holds alpha.",
        }),
        "utf8",
      );
      ctx.writeOutcome(
        outcome({
          summary: "amended alpha",
          stallRoutes: [
            {
              slug: "alpha",
              action: "amend",
              reason: "the flow name was never configured",
            },
          ],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
}

async function startsAmendedTaskFreshWhenParkKeptPart3(
  harness: FakeHarness,
  repo: ReturnType<typeof stallSetup>["repo"],
  scope: Awaited<ReturnType<typeof startsAmendedTaskFreshWhenParkKeptPart1>>,
) {
  const { runtime } = scope;
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n", "utf8");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "alpha implemented",
          changeSummary: "add alpha.txt",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "alpha", step: "implement" }) },
  );

  const result = await runDispatch(runtime, { iteration: 1 });
  expect(result.reason).toBe("boundary");
  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.alpha!.status).toBe("merged");
  // One agent turn only: the amendment started the work, nothing preceded it.
  expect(
    records.filter(
      (r) =>
        r.slug === "alpha" && r.actor === "agent" && r.step === "implement",
    ),
  ).toHaveLength(1);
  expect(repo.git(["show", "factory/demo:alpha.txt"]).stdout.trim()).toBe(
    "alpha",
  );
}

async function splitsParkedParkIntoOneTaskPerPart1(
  repo: ReturnType<typeof stallSetup>["repo"],
  goal: string,
  harness: FakeHarness,
  ALPHA_BODY: "Write alpha.txt.\nDone when: alpha.txt holds alpha.",
) {
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await runtime.store.writeTask(
    task("alpha", { scope: ["alpha.txt"], body: ALPHA_BODY }),
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: {
            ending: "no-commit",
            why: "blocked",
            note: "alpha too big",
          },
          summary: "alpha too big",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "alpha", step: "implement" }) },
  );
  scriptConfirmStopping(harness, "alpha");

  return { runtime };
}

async function splitsParkedParkIntoOneTaskPerPart2(
  harness: FakeHarness,
  scope: Awaited<ReturnType<typeof splitsParkedParkIntoOneTaskPerPart1>>,
) {
  const { runtime } = scope;
  harness.script(
    async (req, ctx) => {
      await holdOpenConcerns(runtime);
      fs.writeFileSync(
        path.join(runtime.store.tasksDir, "alpha-a.md"),
        renderTaskFile(
          task("alpha-a", {
            scope: ["alpha-a.txt"],
            base: "alpha",
            source: "stall: 1",
            body: `First half.\nDone when: alpha-a.txt holds a.`,
          }),
        ),
        "utf8",
      );
      fs.writeFileSync(
        path.join(runtime.store.tasksDir, "alpha-b.md"),
        renderTaskFile(
          task("alpha-b", {
            scope: ["alpha-b.txt"],
            base: "alpha",
            source: "stall: 1",
            body: `Second half.\nDone when: alpha-b.txt holds b.`,
          }),
        ),
        "utf8",
      );
      ctx.writeOutcome(
        outcome({
          summary: "split alpha",
          stallRoutes: [
            {
              slug: "alpha",
              action: "split",
              reason: "two separable outcomes",
            },
          ],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
}

async function splitsParkedParkIntoOneTaskPerPart3(
  repo: ReturnType<typeof stallSetup>["repo"],
  harness: FakeHarness,
  scope: Awaited<ReturnType<typeof splitsParkedParkIntoOneTaskPerPart1>>,
) {
  const { runtime } = scope;
  for (const half of ["alpha-a", "alpha-b"]) {
    harness.script(
      (req, ctx) => {
        fs.writeFileSync(
          path.join(req.cwd!, `${half}.txt`),
          `${half}\n`,
          "utf8",
        );
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: `${half} implemented`,
            changeSummary: `add ${half}.txt`,
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug: half, step: "implement" }) },
    );
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: `${half} approved`,
            verdict: "approve",
            changeSummary: `add ${half}.txt`,
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug: half, step: "review" }) },
    );
  }

  const result = await runDispatch(runtime, { iteration: 1 });
  expect(result.reason).toBe("boundary");
  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.alpha!.status).toBe("parked");
  expect(state.tasks["alpha-a"]!.status).toBe("merged");
  expect(state.tasks["alpha-b"]!.status).toBe("merged");
  expect(repo.git(["show", "factory/demo:alpha-a.txt"]).stdout).toContain(
    "alpha-a",
  );
  expect(repo.git(["show", "factory/demo:alpha-b.txt"]).stdout).toContain(
    "alpha-b",
  );
}

function registerStallPMZeroMergeStallInTheRunningIterationPart4(): void {
  it("starts an amended task fresh when its park kept no branch", async () => {
    const { repo, goal, harness } = stallSetup();
    try {
      const scope1 = await startsAmendedTaskFreshWhenParkKeptPart1(
        goal,
        harness,
        ALPHA_BODY,
        repo,
      );
      await startsAmendedTaskFreshWhenParkKeptPart2(harness, repo, scope1);
      await startsAmendedTaskFreshWhenParkKeptPart3(harness, repo, scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("splits a parked park into one task per outcome, each on its kept branch", async () => {
    const { repo, goal, harness } = stallSetup();
    try {
      const scope1 = await splitsParkedParkIntoOneTaskPerPart1(
        repo,
        goal,
        harness,
        ALPHA_BODY,
      );
      await splitsParkedParkIntoOneTaskPerPart2(harness, scope1);
      await splitsParkedParkIntoOneTaskPerPart3(repo, harness, scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerStallPMZeroMergeStallInTheRunningIterationPart5(): void {
  it("never runs the stall turn on a drained iteration", async () => {
    await runDispatchScenario({
      repo: {
        limits: {
          turns: 1,
        },
      },
      tasks: [task("alpha", { scope: ["alpha.txt"], body: ALPHA_BODY })],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: {
                  ending: "no-commit",
                  why: "blocked",
                  note: "alpha stuck",
                },
                summary: "alpha stuck",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "alpha", step: "implement" }) },
        );
        scriptConfirmStopping(harness, "alpha");
      },
      assert: ({ dispatch: result, harness, records, state }) => {
        expect(result.reason).toBe("drained");
        expect(pmCalls(harness)).toBe(0);
        expect(records.some((r) => r.step === "stall-routes")).toBe(false);
        expect(state.tasks.alpha!.status).toBe("parked");
      },
    });
  });
}

function registerStallPMZeroMergeStallInTheRunningIterationPart6(): void {
  it("falls back to the boundary when the stall turn never validates", async () => {
    await runDispatchScenario({
      repo: { limits: {} },
      tasks: [task("alpha", { scope: ["alpha.txt"], body: ALPHA_BODY })],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: {
                  ending: "no-commit",
                  why: "blocked",
                  note: "alpha stuck",
                },
                summary: "alpha stuck",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "alpha", step: "implement" }) },
        );
        scriptConfirmStopping(harness, "alpha");
        // Two rungs, one alias: both omit stallRoutes, so the ladder exhausts.
        for (let i = 0; i < 2; i++) {
          harness.script(
            (req, ctx) => {
              ctx.writeOutcome(outcome({ summary: "no routes" }));
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step: "pm" }) },
          );
        }
      },
      assert: async ({ dispatch: result, harness, records, runtime }) => {
        expect(result.reason).toBe("boundary");
        expect(pmCalls(harness)).toBe(2);
        const routes = records.filter((r) => r.step === "stall-routes");
        expect(routes).toHaveLength(1);
        expect(routes[0]!.ok).toBe(false);
        expect(causeText(routes[0]!.cause)).toContain("stallRoutes");
        const files = await runtime.store.listDir("tasks");
        expect(files).toEqual(["alpha.md"]);
      },
    });
  });
}

describe("stall PM — zero-merge stall in the running iteration", () => {
  registerStallPMZeroMergeStallInTheRunningIterationPart4();

  registerStallPMZeroMergeStallInTheRunningIterationPart5();

  registerStallPMZeroMergeStallInTheRunningIterationPart6();
});
