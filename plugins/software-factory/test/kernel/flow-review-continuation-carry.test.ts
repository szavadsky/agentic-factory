import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { spikeReportPath } from "../../src/kernel/spike-report.js";
import { noBound } from "../helpers/consult-bound.js";
import { causeText, task } from "./helpers.js";
import { lastCallReviewFlows, lastCallSpikeFlows } from "./last-call-flows.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  scriptSettler,
  scriptStallJudgedNothing,
  scriptStallLeave,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

function reviewCalls(harness: FakeHarness) {
  return harness.calls.filter((req) => fakeTurnIdentity(req).step === "review");
}

async function parksEmptyDiffWhenKeptWorkAlreadyPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n", "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "alpha implemented",
        changeSummary: "add alpha.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "alpha rejected",
        verdict: "reject",
        changeSummary: "reject alpha",
      }),
    );
    return fakeTurnResult(req);
  });
  scriptStallLeave(harness, ["alpha"]);
  scriptStallLeave(harness, ["beta"]);
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const checkout = goalCheckout(repo, goal);
  await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
  await runDispatch(runtime, { ...noBound, iteration: 1 });

  // Another landing puts the same tree on the head: the kept branch
  // carries nothing beyond it.
  fs.writeFileSync(path.join(checkout, "alpha.txt"), "alpha\n", "utf8");
  repo.git(["add", "-A"], { cwd: checkout });
  repo.git(["commit", "-m", "factory: land same alpha"], { cwd: checkout });

  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "nothing to do",
        changeSummary: "no change",
      }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "should never review",
        verdict: "approve",
        changeSummary: "approve",
      }),
    );
    return fakeTurnResult(req);
  });
  scriptSettler(harness, {
    summary: "the kept work is already on the head",
    verdict: "reject",
  });
  await writeTask(
    runtime,
    task("beta", { base: "alpha", scope: ["alpha.txt"] }),
  );
  const result = await runDispatch(runtime, { ...noBound, iteration: 2 });
  expect(result.reason).toBe("boundary");

  const records = await runtime.store.listRecords();

  return { runtime, records };
}

async function parksEmptyDiffWhenKeptWorkAlreadyPart2(
  scope: Awaited<ReturnType<typeof parksEmptyDiffWhenKeptWorkAlreadyPart1>>,
) {
  const { runtime, records } = scope;
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.beta!.status).toBe("parked");
  expect(causeText(state.tasks.beta!.cause)).toContain(
    "the kept work is already on the head",
  );
  expect(
    records.filter(
      (r) => r.slug === "beta" && r.step === "stopped-task-settler",
    ),
  ).toHaveLength(1);
  expect(
    records.filter((r) => r.slug === "beta" && r.step === "review"),
  ).toEqual([]);
  expect(
    records.filter(
      (r) => r.slug === "beta" && r.step === "merge" && r.ok === true,
    ),
  ).toEqual([]);
  const advance = records.find(
    (r) => r.slug === "beta" && r.step === "base-advance",
  );
  expect(advance?.headTree).toBeDefined();
  expect(advance?.tree).toBe(advance?.headTree);
}

describe("continuation carry", () => {
  it("parks empty-diff when the kept work is already on the head", async () => {
    // Last-call review: alpha's reject parks on its first call.
    const { repo, goal } = setupFlowRepo({
      process: { flows: lastCallReviewFlows() },
    });
    try {
      const scope1 = await parksEmptyDiffWhenKeptWorkAlreadyPart1(repo, goal);
      await parksEmptyDiffWhenKeptWorkAlreadyPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("review last call", () => {
  it("renders the last-call prompt on the third review and refuses changes", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        scriptStallJudgedNothing(harness);
        const implement = (content: string) => (req: any, ctx: any) => {
          fs.writeFileSync(
            path.join(req.cwd!, "task.txt"),
            `${content}\n`,
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: `wrote ${content}`,
              changeSummary: `write ${content}`,
            }),
          );
          return fakeTurnResult(req);
        };
        const changes = (summary: string) => (req: any, ctx: any) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary,
              verdict: "changes",
              changeSummary: summary,
            }),
          );
          return fakeTurnResult(req);
        };
        harness.script(implement("v1"));
        harness.script(changes("1. task.txt: needs v2"));
        harness.script(implement("v2"));
        harness.script(changes("1. task.txt: needs v3"));
        harness.script(implement("v3"));
        harness.script(changes("1. task.txt: still rough"));
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "ships with recorded debt",
              verdict: "approve",
              changeSummary: "approve task.txt v3",
              concerns: [
                {
                  kind: "risk",
                  text: "last call concern",
                },
              ],
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: ({ dispatch, harness, records, state }) => {
        expect(dispatch.reason).toBe("boundary");
        const reviews = reviewCalls(harness);
        expect(reviews).toHaveLength(4);
        expect(promptWithFolder(reviews[3]!)).toContain(
          '- verdict "changes" is not available on the last review call: approve with concerns, or reject',
        );

        const lastReview = records.find(
          (r) =>
            r.slug === "task" &&
            r.step === "review" &&
            r.round === 3 &&
            r.actor === "agent",
        );
        expect(lastReview?.outcome?.verdict).toBe("approve");
        expect(lastReview?.repairFindings).toContain(
          'verdict "changes" is not available on the last review call: approve with concerns, or reject',
        );
        const debt = records.find(
          (r) => r.slug === "task" && r.step === "debt",
        );
        expect(debt?.outcome?.concerns[0]?.kind).toBe("debt");
        expect(debt?.outcome?.concerns[0]?.text).toBe("last call concern");

        expect(state.tasks.task!.status).toBe("merged");
        expect(state.tasks.task!.round).toBe(3);
      },
    });
  });

  it("parks a reject on the spike's only review and keeps its branch", async () => {
    await runDispatchScenario({
      // Last-call spike review (the first call is the last): one reject parks.
      repo: { process: { flows: lastCallSpikeFlows() } },
      tasks: [
        task("probe", { kind: "spike", flow: "spike", scope: ["finding.md"] }),
      ],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(
            path.join(req.cwd!, "finding.md"),
            "# Finding\n\nUse the cache.\n",
            "utf8",
          );
          fs.mkdirSync(path.join(req.cwd!, ".factory/spikes"), {
            recursive: true,
          });
          fs.writeFileSync(
            path.join(req.cwd!, spikeReportPath("probe")),
            "# Finding\n\nUse the cache.\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "finding written",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "not worth shipping",
              verdict: "reject",
            }),
          );
          return fakeTurnResult(req);
        });
        scriptStallLeave(harness, ["probe"]);
      },
      assert: ({ dispatch, harness, state, repo }) => {
        expect(dispatch.reason).toBe("boundary");
        const reviews = reviewCalls(harness);
        expect(reviews).toHaveLength(1);

        expect(state.tasks.probe!.status).toBe("parked");
        expect(causeText(state.tasks.probe!.cause)).toContain(
          "change-requests-exhausted",
        );
        expect(
          repo
            .git(["show", "factory-task/demo/probe:finding.md"])
            .stdout.trim(),
        ).toBe("# Finding\n\nUse the cache.");
        expect(
          repo.git(["show", "factory/demo:finding.md"], { allowFail: true })
            .code,
        ).not.toBe(0);
      },
    });
  });

  it("returns a reply-only fix to review and consumes a change request", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "v1",
              changeSummary: "add task.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "1. task.txt: needs v2",
              verdict: "changes",
              changeSummary: "request v2",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "replied without a change",
              changeSummary: "reply to finding",
              replies: [{ finding: 1, reply: "already covered in v1" }],
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "1. task.txt: still needs v2",
              verdict: "changes",
              changeSummary: "request v2 again",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v2\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "v2",
              changeSummary: "update task.txt to v2",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "approved",
              verdict: "approve",
              changeSummary: "approve v2",
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: ({ dispatch, harness, state }) => {
        expect(dispatch.reason).toBe("boundary");

        const reviews = reviewCalls(harness);
        expect(reviews).toHaveLength(3);

        expect(state.tasks.task!.status).toBe("merged");
        expect(state.tasks.task!.round).toBe(3);
      },
    });
  });
});
