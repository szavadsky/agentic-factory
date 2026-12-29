import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { shellQuote } from "../../src/core/shell-quote.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { spikeReportPath } from "../../src/kernel/spike-report.js";
import { noBound } from "../helpers/consult-bound.js";
import { makeTmp } from "../helpers/tmp.js";
import { task } from "./helpers.js";
import { lastCallReviewFlows } from "./last-call-flows.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptSettler,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

async function landsNoChangeFirstTurnCarryingKeptPart1(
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
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
  await runDispatch(runtime, { ...noBound, iteration: 1 });

  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "kept branch already meets done-when",
        changeSummary: "keep alpha.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  await writeTask(
    runtime,
    task("beta", {
      base: "alpha",
      flow: "just-implement",
      scope: ["alpha.txt"],
    }),
  );
  const result = await runDispatch(runtime, { ...noBound, iteration: 2 });
  expect(result.reason).toBe("boundary");

  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.beta!.status).toBe("merged");
  expect(records.filter((r) => r.slug === "beta" && r.step === "park")).toEqual(
    [],
  );

  return { records };
}

async function landsNoChangeFirstTurnCarryingKeptPart2(
  scope: Awaited<ReturnType<typeof landsNoChangeFirstTurnCarryingKeptPart1>>,
) {
  const { records } = scope;
  expect(
    records.filter((r) => r.slug === "beta" && r.step === "checks"),
  ).toHaveLength(1);
  expect(
    records.filter((r) => r.slug === "beta" && r.step === "review"),
  ).toEqual([]);
  const advance = records.find(
    (r) => r.slug === "beta" && r.step === "base-advance",
  );
  expect(advance?.headTree).toBeDefined();
  expect(advance?.tree).not.toBe(advance?.headTree);
}

async function landsNoChangeFirstTurnCarryingKeptPart1_1(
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
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
  await runDispatch(runtime, { ...noBound, iteration: 1 });

  let sawAlpha = false;
  harness.script((req, ctx) => {
    sawAlpha = fs.existsSync(path.join(req.cwd!, "alpha.txt"));
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "kept branch already meets done-when",
        changeSummary: "keep alpha.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "beta approved",
        verdict: "approve",
        changeSummary: "keep alpha.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  await writeTask(
    runtime,
    task("beta", { base: "alpha", scope: ["alpha.txt"] }),
  );
  const result = await runDispatch(runtime, { ...noBound, iteration: 2 });
  expect(result.reason).toBe("boundary");
  expect(sawAlpha).toBe(true);

  const records = await runtime.store.listRecords();

  return { runtime, records };
}

async function landsNoChangeFirstTurnCarryingKeptPart2_1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  scope: Awaited<ReturnType<typeof landsNoChangeFirstTurnCarryingKeptPart1_1>>,
) {
  const { runtime, records } = scope;
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.beta!.status).toBe("merged");
  expect(records.filter((r) => r.slug === "beta" && r.step === "park")).toEqual(
    [],
  );
  expect(
    records.filter((r) => r.slug === "beta" && r.step === "checks"),
  ).toHaveLength(1);
  expect(
    records.filter((r) => r.slug === "beta" && r.step === "review"),
  ).toHaveLength(1);
  const advance = records.find(
    (r) => r.slug === "beta" && r.step === "base-advance",
  );
  expect(advance?.headTree).toBeDefined();
  expect(advance?.tree).not.toBe(advance?.headTree);
  const firstImplement = records
    .filter(
      (r) => r.slug === "beta" && r.step === "implement" && r.actor === "agent",
    )
    .sort((a, b) => a.seq - b.seq)[0];
  expect(firstImplement?.tree).toBe(advance?.tree);
  expect(repo.git(["show", "factory/demo:alpha.txt"]).stdout.trim()).toBe(
    "alpha",
  );
}

describe("empty diff", () => {
  it("sends an empty implement turn to the settler, never straight to the reviewer", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "reported done without a change",
              changeSummary: "no change",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "reported done without a change",
              changeSummary: "no change",
            }),
          );
          return fakeTurnResult(req);
        });
        scriptSettler(harness, {
          summary: "the branch contradicts the done-when",
          verdict: "reject",
        });
        scriptStallLeave(harness, ["task"]);
      },
      assert: ({ dispatch, harness, records, repo, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("parked");
        expect(state.tasks.task!.cause?.kind).toBe("empty-diff");
        // Two implement turns, its settler and the PM stall turn; no reviewer.
        expect(harness.calls.length).toBe(4);
        expect(
          records.filter((r) => r.slug === "task" && r.step === "review"),
        ).toEqual([]);
        expect(
          records.filter(
            (r) => r.slug === "task" && r.step === "stopped-task-settler",
          ),
        ).toHaveLength(1);
        expect(
          records.filter(
            (r) =>
              r.slug === "task" &&
              r.step === "park" &&
              r.cause?.kind === "empty-diff",
          ),
        ).toHaveLength(1);
        expect(
          repo.git(["show", "factory/demo:task.txt"], { allowFail: true }).code,
        ).not.toBe(0);
      },
    });
  });

  it("carries a twice-red flake to review after the empty-fix signal approves", async () => {
    // m5-kept-land (i30) under the no-progress debounce: the first empty
    // earns one more fix turn with no checks run, the second signals, and
    // the settler\u2019s approve re-gates the same tree, which comes back
    // green. No automatic second run; the flake clears on the approved run.
    const dir = makeTmp("factory-gatefix-");
    const count = path.join(dir, "count");
    // Red on the first two runs (initial + the flake re-run), then green: no
    // gate-flake record, one red checks record, and the fix turns run.
    const twiceRed =
      `echo run >> ${shellQuote(count)}; ` +
      `if [ "$(grep -c . ${shellQuote(count)})" -ge 3 ]; then exit 0; ` +
      `else printf 'src/t.test.ts:\\n(fail) suite > broken test\\n'; exit 1; fi`;
    try {
      await runDispatchScenario({
        repo: { gates: [{ id: "unit", command: twiceRed }] },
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
          harness.script(
            (req, ctx) => {
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "unit may be the task; fix round",
                  verdict: "changes",
                }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step: "stopped-task-settler" }) },
          );
          harness.script((req, ctx) => {
            // Writes nothing: the failure did not reproduce.
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "verified done; no change needed",
                changeSummary: "verify task.txt",
              }),
            );
            return fakeTurnResult(req);
          });
          harness.script((req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "verified again; still no change",
                changeSummary: "verify task.txt",
              }),
            );
            return fakeTurnResult(req);
          });
          scriptSettler(harness, {
            summary: "twice-red flake; re-gate the same tree",
            verdict: "approve",
          });
          harness.script(
            (req, ctx) => {
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "qa accepted",
                  qa: { verdict: "accept" },
                }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step: "qa" }), fallback: true },
          );
          harness.script(
            (req, ctx) => {
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "approved",
                  verdict: "approve",
                  changeSummary: "add task.txt",
                }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step: "review" }), fallback: true },
          );
        },
        assert: ({ dispatch, harness, records, state }) => {
          expect(dispatch.reason).toBe("boundary");
          expect(state.tasks.task!.status).toBe("merged");
          // Implement, the settler\u2019s changes, two empty fixes, the
          // settler\u2019s approve, QA, review.
          expect(harness.calls).toHaveLength(7);

          const checks = records.filter(
            (r) => r.slug === "task" && r.step === "checks",
          );
          expect(checks).toHaveLength(2);
          expect(checks[0]!.ok).toBe(false);
          expect(checks[1]!.ok).toBe(true);
          expect(checks[0]!.tree).toBe(checks[1]!.tree);
          expect(
            records.filter((r) => r.slug === "task" && r.step === "gate-flake"),
          ).toHaveLength(0);
          expect(
            records.filter((r) => r.slug === "task" && r.step === "park"),
          ).toHaveLength(0);
          const runs = fs.readFileSync(count, "utf8").trim().split("\n").length;
          expect(runs).toBe(3);
        },
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not empty-diff park a spike turn; the missing report earns a gate fix", async () => {
    await runDispatchScenario({
      tasks: [
        task("probe", { kind: "spike", flow: "spike", scope: ["finding.md"] }),
      ],
      script: (harness) => {
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "the cache approach holds; no artifact needed",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "the missing report is the task's; fix it",
                verdict: "changes",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "stopped-task-settler" }) },
        );
        harness.script((req, ctx) => {
          fs.mkdirSync(path.join(req.cwd!, ".factory/spikes"), {
            recursive: true,
          });
          fs.writeFileSync(
            path.join(req.cwd!, spikeReportPath("probe")),
            "# Finding\n\nThe cache approach holds.\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "report committed",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "finding is sound",
              verdict: "approve",
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: ({ dispatch, harness, records, state }) => {
        expect(dispatch.reason).toBe("boundary");
        // The spike finished and its missing report earned a gate fix.
        expect(state.tasks.probe!.status).toBe("finished");
        expect(state.tasks.probe!.cause).toBeUndefined();
        expect(harness.calls.length).toBe(4);
        expect(
          records.filter((r) => r.slug === "probe" && r.step === "park"),
        ).toEqual([]);
        expect(
          records.filter(
            (r) => r.slug === "probe" && r.step === "finish" && r.ok === true,
          ),
        ).toHaveLength(1);
      },
    });
  });
});

describe("continuation carry", () => {
  it("lands a no-change first turn carrying kept work past checks to review", async () => {
    // Last-call review: alpha's first call rejects and parks.
    const { repo, goal } = setupFlowRepo({
      process: { flows: lastCallReviewFlows() },
    });
    try {
      const scope1 = await landsNoChangeFirstTurnCarryingKeptPart1_1(
        repo,
        goal,
      );
      await landsNoChangeFirstTurnCarryingKeptPart2_1(repo, scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("lands a no-change first turn carrying kept work past checks to merge on just-implement", async () => {
    // Last-call review: alpha's first call rejects and parks.
    const { repo, goal } = setupFlowRepo({
      process: { flows: lastCallReviewFlows() },
    });
    try {
      const scope1 = await landsNoChangeFirstTurnCarryingKeptPart1(repo, goal);
      await landsNoChangeFirstTurnCarryingKeptPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
