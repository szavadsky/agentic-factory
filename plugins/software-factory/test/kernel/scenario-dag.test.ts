import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { reduceTask } from "../../src/kernel/derive/task-reduce.js";
import { derive } from "../../src/kernel/derive.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import { next } from "../../src/kernel/next.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { rec, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  type FlowRepoOptions,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

/**
 * Two parallel productive steps joining into one reviewer. Step ids are single
 * tokens: the harness recovers a turn's step from its record directory name.
 */
function parallelFlow(): Record<string, unknown> {
  return {
    flows: {
      "two-parallel-review": {
        steps: [
          {
            id: "cotaa",
            prompt: "implementer",
            schema: "implement",
            alias: "implementer",
            after: [],
          },
          {
            id: "cotbb",
            prompt: "implementer",
            schema: "implement",
            alias: "implementer",
            after: [],
          },
          {
            id: "review",
            prompt: "reviewer",
            alias: "reviewer",
            review: true,
            changeRequests: 0,
            deliverable: "verdict",
            after: ["cotaa", "cotbb"],
          },
        ],
      },
    },
  };
}

function agentSteps(records: StepRecord[]): string[] {
  return records
    .filter((r) => r.slug === "task" && r.actor === "agent")
    .sort((a, b) => a.seq - b.seq)
    .map((r) => r.step);
}

const PARALLEL_REPO_OPTS: FlowRepoOptions = {
  process: parallelFlow(),
  // A custom process replaces the default aliases, so the vocabulary
  // outside the flow must be restated.
  aliases: {
    architect: { harness: "fake", model: "fake-architect" },
    pm: { harness: "fake", model: "fake-pm" },
    digest: { harness: "fake", model: "fake-digest" },
    implementer: { harness: "fake", model: "fake-impl" },
    reviewer: { harness: "fake", model: "fake-review" },
    steward: { harness: "fake", model: "fake-steward" },
    "tech-lead": { harness: "fake", model: "fake-check" },
    intent: { harness: "fake", model: "fake-intent" },
    "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
    "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
  },
};

function scriptParallel(harness: FakeHarness): void {
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "a.txt"), "from-a\n", "utf8");
    ctx.writeOutcome({
      ending: { ending: "integrate" },
      summary: "wrote a",
      changeSummary: "wrote a",
      concerns: [],
      forward: [],
    });
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    expect(fs.existsSync(path.join(req.cwd!, "a.txt"))).toBe(true);
    fs.writeFileSync(
      path.join(req.cwd!, "b.txt"),
      `${fs.readFileSync(path.join(req.cwd!, "a.txt"), "utf8").trim()}+b\n`,
      "utf8",
    );
    ctx.writeOutcome({
      ending: { ending: "integrate" },
      summary: "wrote b on a",
      changeSummary: "wrote b on a",
      concerns: [],
      forward: [],
    });
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    expect(fs.existsSync(path.join(req.cwd!, "a.txt"))).toBe(true);
    expect(fs.existsSync(path.join(req.cwd!, "b.txt"))).toBe(true);
    ctx.writeOutcome({
      ending: { ending: "integrate" },
      summary: "approved",
      verdict: "approve",
      changeSummary: "approved a and b",
      concerns: [],
      forward: [],
    });
    return fakeTurnResult(req);
  });
}

function runParallelMergedTest(): void {
  it("runs two parallel steps joining into a reviewer", async () => {
    await runDispatchScenario({
      repo: PARALLEL_REPO_OPTS,
      tasks: [
        task("task", {
          flow: "two-parallel-review",
          scope: ["a.txt", "b.txt"],
        }),
      ],
      script: scriptParallel,
      assert: ({ dispatch, records, state, repo }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(agentSteps(records)).toEqual(["cotaa", "cotbb", "review"]);
        expect(state.tasks.task!.status).toBe("merged");
        expect(repo.git(["show", "factory/demo:a.txt"]).stdout.trim()).toBe(
          "from-a",
        );
        expect(repo.git(["show", "factory/demo:b.txt"]).stdout.trim()).toBe(
          "from-a+b",
        );
      },
    });
  });
}

function runPredecessorBlockedTest(): void {
  it("a step whose predecessor never completes is not ready", async () => {
    const { repo, goal } = setupFlowRepo(PARALLEL_REPO_OPTS);
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome({
            ending: { ending: "no-commit", why: "blocked", note: "stuck" },
            summary: "stuck",
            concerns: [],
            forward: [],
          });
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "cotaa" }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const taskFile = task("task", {
        flow: "two-parallel-review",
        scope: ["a.txt"],
      });
      await writeTask(runtime, taskFile);
      await blockedDrivenPart(runtime, taskFile);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

async function blockedDrivenPart(
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  taskFile: ReturnType<typeof task>,
): Promise<void> {
  // Drive the first step, which reports blocked. The records it writes
  // are the whole derivation: the sibling step never becomes ready.
  const before = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  await executeTaskAction(
    runtime,
    taskFile,
    { kind: "step", slug: "task", step: "cotaa", round: 1 },
    1,
    before.tasks.task!,
  );
  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.task!.status).toBe("ready");
  expect(agentSteps(records)).toEqual(["cotaa"]);
  // A blocked proposal waits for the reviewer; the reviewer's unfinished
  // predecessor keeps it out of the next actions while cotbb still runs.
  expect(state.tasks.task!.phase).toBe("cotbb");
  expect(state.tasks.task!.park).toBeUndefined();
  const actions = next(state, runtime.limits, new Set());
  expect(actions).toContainEqual({
    kind: "step",
    slug: "task",
    step: "cotbb",
    round: 1,
  });
  expect(actions).not.toContainEqual(
    expect.objectContaining({ step: "review" }),
  );
}

function runExplorationChainTest(): void {
  it("hands a dependent implement turn the findings of its finished poc deps with no architect turn between", async () => {
    const approaches = ["poc-a", "poc-b", "poc-c"];
    const prompts: string[] = [];
    await runDispatchScenario({
      tasks: [
        ...approaches.map((slug) => task(slug, { type: "poc" })),
        task("build", { deps: approaches }),
      ],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            const { slug, step } = fakeTurnIdentity(req);
            if (step === "implement" && slug === "build") {
              prompts.push(promptWithFolder(req));
              fs.writeFileSync(path.join(req.cwd!, "built.txt"), "built\n");
            }
            ctx.writeOutcome(
              step === "implement"
                ? {
                    ending: { ending: "integrate" },
                    summary: `finding of ${slug}`,
                    changeSummary: `${slug} done`,
                    concerns: [],
                    forward: [],
                  }
                : {
                    ending: { ending: "integrate" },
                    summary: "ok",
                    verdict: "approve",
                    concerns: [],
                    forward: [],
                  },
            );
            return fakeTurnResult(req);
          },
          { fallback: true },
        );
      },
      assert: ({ records }) => {
        expect(prompts).toHaveLength(1);
        for (const slug of approaches) {
          expect(prompts[0]).toContain(`- ${slug}: finding of ${slug}`);
        }
        const first = (slug: string) =>
          Math.min(...records.filter((r) => r.slug === slug).map((r) => r.seq));
        for (const slug of approaches) {
          expect(first("build")).toBeGreaterThan(
            Math.max(
              ...records.filter((r) => r.slug === slug).map((r) => r.seq),
            ),
          );
        }
        expect(records.some((r) => r.step === "architect")).toBe(false);
      },
    });
  });
}

function runAlreadyDoneEndingTest(): void {
  it("finishes the task when a step reports an already-done ending", () => {
    const flow = {
      dag: true,
      steps: [
        {
          id: "cotaa",
          prompt: "implementer",
          schema: "implement",
          alias: "implementer",
          after: [],
        },
        {
          id: "review",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          changeRequests: 0,
          deliverable: "verdict",
          after: ["cotaa"],
        },
      ],
    };
    const r = rec(1, {
      slug: "task",
      step: "cotaa",
      outcome: {
        ending: {
          ending: "no-commit",
          why: "already-done",
          note: "verified on HEAD",
        },
        summary: "already done",
        concerns: [],
        forward: [],
      },
    });
    const reduced = reduceTask(task("task"), [r], flow);
    expect(reduced.phase).toBe("finish");
    expect(reduced.park).toBeUndefined();
  });
}

describe("flows as DAGs", () => {
  runExplorationChainTest();
  runParallelMergedTest();
  runPredecessorBlockedTest();
  runAlreadyDoneEndingTest();
});
