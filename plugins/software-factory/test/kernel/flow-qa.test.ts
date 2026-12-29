import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type FakeHarness,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { TurnRequest } from "../../src/harness/types.js";
import { DEFAULT_FLOWS, reduceTask } from "../../src/kernel/derive-task.js";
import { launchKindOf } from "../../src/kernel/metrics.js";
import { qaReportOf } from "../../src/kernel/qa.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { rec, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

function qaOutcome(
  verdict: "accept" | "changes",
  findings: string[] = [],
  summary = "qa",
): StepRecord["outcome"] {
  return {
    ending: { ending: "integrate" },
    summary,
    concerns: [],
    forward: [],
    qa: { verdict, findings },
  } as StepRecord["outcome"];
}

function qaRecord(
  seq: number,
  round: number,
  verdict: "accept" | "changes",
  findings: string[] = [],
  summary = "qa",
): StepRecord {
  return rec(seq, {
    step: "qa",
    round,
    tree: "tree-1",
    outcome: qaOutcome(verdict, findings, summary),
  });
}

/** The v1 implement turn, the QA accept and the reviewer's approval. */
function scriptAcceptFlow(harness: FakeHarness): void {
  harness.script((req: TurnRequest, ctx) => {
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
    (req: TurnRequest, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "accepted",
          qa: { verdict: "accept" },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "qa" }) },
  );
  harness.script((req: TurnRequest, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "approved",
        verdict: "approve",
        changeSummary: "add task.txt",
      }),
    );
    return fakeTurnResult(req);
  });
}

/** Two QA rounds: changes with a finding, then accept after the implementer's fix. */
function scriptQaChangesFlow(harness: FakeHarness): void {
  harness.script((req: TurnRequest, ctx) => {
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
    (req: TurnRequest, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "needs another pass",
          qa: { verdict: "changes", findings: ["task.txt:1 needs v2"] },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "qa" }) },
  );
  harness.script((req: TurnRequest, ctx) => {
    expect(promptWithFolder(req)).toContain("1. task.txt:1 needs v2");
    fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v2\n", "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "raised to v2",
        changeSummary: "update task.txt to v2",
        replies: [{ finding: 1, reply: "raised to v2" }],
      }),
    );
    return fakeTurnResult(req);
  });
  harness.script(
    (req: TurnRequest, ctx) => {
      expect(promptWithFolder(req)).toContain("1. task.txt:1 needs v2");
      expect(promptWithFolder(req)).toContain("finding 1: raised to v2");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "accepted",
          qa: { verdict: "accept" },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "qa" }) },
  );
  harness.script((req: TurnRequest, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "approved",
        verdict: "approve",
        changeSummary: "add task.txt",
      }),
    );
    return fakeTurnResult(req);
  });
}

/** QA edits its own test file: the kernel gates it before the reviewer reads the tree. */
function scriptQaEditFlow(harness: FakeHarness): void {
  harness.script((req: TurnRequest, ctx) => {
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
    (req: TurnRequest, ctx) => {
      fs.writeFileSync(
        path.join(req.cwd!, "qa.test.ts"),
        'throw new Error("covered");\n',
        "utf8",
      );
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "added coverage",
          qa: { verdict: "accept" },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "qa" }) },
  );
  harness.script((req: TurnRequest, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "approved",
        verdict: "approve",
        changeSummary: "approve coverage",
      }),
    );
    return fakeTurnResult(req);
  });
}

describe("default development flow", () => {
  it("runs implement, checks, QA, review in that order", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: scriptAcceptFlow,
      prime: (runtime) => {
        expect(
          runtime.configs.process.flows["implement-review"]!.steps.map(
            (step) => step.id,
          ),
        ).toEqual(["implement", "qa", "review", "resolve"]);
      },
      assert: ({ dispatch, records, state }) => {
        expect(dispatch.reason).toBe("boundary");
        const agents = records
          .filter((r) => r.slug === "task" && r.actor === "agent")
          .sort((a, b) => a.seq - b.seq);
        expect(agents.map((r) => r.step)).toEqual([
          "implement",
          "qa",
          "review",
        ]);
        expect(qaReportOf(agents[1]!.outcome)?.verdict).toBe("accept");

        const checks = records.filter(
          (r) => r.slug === "task" && r.step === "checks",
        );
        // The checks before QA already judged the accepted tree: no duplicate
        // run before the reviewer.
        expect(checks).toHaveLength(1);
        expect(checks[0]!.seq).toBeGreaterThan(agents[0]!.seq);
        expect(checks[0]!.seq).toBeLessThan(agents[1]!.seq);

        expect(state.tasks.task!.status).toBe("merged");
        expect(
          records.filter((r) => r.slug === "task" && r.step === "park"),
        ).toEqual([]);
      },
    });
  });

  it("repairs a QA turn that delivers no qa verdict", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      // A QA turn with no verdict: the kernel repairs it before the review reads the tree.
      script: (harness) => {
        harness.script((req: TurnRequest, ctx) => {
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
          (req: TurnRequest, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "no verdict yet",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "qa" }) },
        );
        harness.script((req: TurnRequest, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "approved",
              verdict: "approve",
              changeSummary: "add task.txt",
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: ({ dispatch, harness, records }) => {
        expect(dispatch.reason).toBe("boundary");
        const qaCalls = harness.calls.filter((call) =>
          whenTurn({ step: "qa" })(call),
        );
        expect(qaCalls).toHaveLength(2);

        const qa = records.find(
          (r) => r.slug === "task" && r.step === "qa" && r.actor === "agent",
        )!;
        expect(qaReportOf(qa.outcome)?.verdict).toBe("accept");
        expect(
          records.filter((r) => r.slug === "task" && r.step === "park"),
        ).toEqual([]);
      },
    });
  });

  it("routes QA changes back to the implementer and gates the fix before QA reads it", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: scriptQaChangesFlow,
      assert: ({ dispatch, records, repo, state }) => {
        expect(dispatch.reason).toBe("boundary");
        const agents = records
          .filter((r) => r.slug === "task" && r.actor === "agent")
          .sort((a, b) => a.seq - b.seq);
        expect(agents.map((r) => `${r.step} r${r.round}`)).toEqual([
          "implement r1",
          "qa r1",
          "implement r2",
          "qa r2",
          "review r2",
        ]);
        expect(launchKindOf(agents[1]!)).toBe("qa-finding");
        expect(launchKindOf(agents[3]!)).toBeUndefined();

        const checks = records
          .filter((r) => r.slug === "task" && r.step === "checks")
          .sort((a, b) => a.seq - b.seq);
        expect(checks).toHaveLength(2);
        expect(checks[0]!.seq).toBeGreaterThan(agents[0]!.seq);
        expect(checks[0]!.seq).toBeLessThan(agents[1]!.seq);
        expect(checks[1]!.seq).toBeGreaterThan(agents[2]!.seq);
        expect(checks[1]!.seq).toBeLessThan(agents[3]!.seq);

        expect(state.tasks.task!.status).toBe("merged");
        expect(state.tasks.task!.round).toBe(2);
        expect(repo.git(["show", "factory/demo:task.txt"]).stdout.trim()).toBe(
          "v2",
        );
      },
    });
  });

  it("gates QA's own test edits before the reviewer reads the tree", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt", "qa.test.ts"] })],
      script: scriptQaEditFlow,
      assert: ({ dispatch, records, repo, state }) => {
        expect(dispatch.reason).toBe("boundary");
        const agents = records
          .filter((r) => r.slug === "task" && r.actor === "agent")
          .sort((a, b) => a.seq - b.seq);
        const qa = agents.find((r) => r.step === "qa")!;
        const review = agents.find((r) => r.step === "review")!;
        const checks = records
          .filter((r) => r.slug === "task" && r.step === "checks")
          .sort((a, b) => a.seq - b.seq);
        expect(checks).toHaveLength(2);
        expect(checks[0]!.seq).toBeLessThan(qa.seq);
        expect(checks[1]!.seq).toBeGreaterThan(qa.seq);
        expect(checks[1]!.seq).toBeLessThan(review.seq);
        expect(checks[1]!.tree).toBe(qa.tree);
        expect(review.commit).toBeDefined();

        expect(state.tasks.task!.status).toBe("merged");
        expect(repo.git(["show", "factory/demo:qa.test.ts"]).stdout).toContain(
          "covered",
        );
      },
    });
  });

  it("keeps the QA step in the fallback flow catalog", () => {
    const steps = DEFAULT_FLOWS["implement-review"]!.steps;
    expect(steps.map((step) => step.id)).toEqual([
      "implement",
      "qa",
      "review",
      "resolve",
    ]);
    expect(steps.find((step) => step.id === "qa")?.qa).toBe(true);
  });

  it("renders milestone limits into implementer, QA and reviewer turns when present and omits them otherwise", async () => {
    const limitLine = "keep old API — live callers depend on it";
    const promptsByTurn = new Map<string, string>();
    await runDispatchScenario({
      tasks: [
        task("limited", { milestone: "m1-limits", scope: ["limited.txt"] }),
        task("nolimits", { milestone: "m2-plain", scope: ["nolimits.txt"] }),
        task("plain", { scope: ["plain.txt"] }),
      ],
      prime: async (runtime) => {
        await runtime.store.plans.write(
          { kind: "goal" },
          [
            "# Plan",
            "",
            "## m1-limits — With limits",
            "- done: works",
            `- limits: ${limitLine}`,
            "",
            "## m2-plain — Without limits",
            "- done: plain",
          ].join("\n"),
        );
      },
      script: (harness) => {
        for (const slug of ["limited", "nolimits", "plain"]) {
          harness.script(
            (req, ctx) => {
              promptsByTurn.set(`${slug}:implement`, promptWithFolder(req));
              fs.writeFileSync(
                path.join(req.cwd!, `${slug}.txt`),
                `${slug}\n`,
                "utf8",
              );
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: slug,
                  changeSummary: `add ${slug}.txt`,
                }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ slug, step: "implement" }) },
          );
          harness.script(
            (req, ctx) => {
              promptsByTurn.set(`${slug}:qa`, promptWithFolder(req));
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "accepted",
                  qa: { verdict: "accept" },
                }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ slug, step: "qa" }) },
          );
          harness.script(
            (req, ctx) => {
              promptsByTurn.set(`${slug}:review`, promptWithFolder(req));
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "approved",
                  verdict: "approve",
                  changeSummary: `add ${slug}.txt`,
                }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ slug, step: "review" }) },
          );
        }
      },
      assert: ({ dispatch, state }) => {
        expect(dispatch.reason).toBe("boundary");
        for (const slug of ["limited", "nolimits", "plain"]) {
          expect(state.tasks[slug]!.status).toBe("merged");
        }
        for (const step of ["implement", "qa", "review"]) {
          const limitedPrompt = promptsByTurn.get(`limited:${step}`)!;
          expect(limitedPrompt).toContain(limitLine);
          expect(limitedPrompt).not.toContain("plan.md");
          expect(promptsByTurn.get(`nolimits:${step}`)).not.toContain(
            "milestone limits:",
          );
          expect(promptsByTurn.get(`plain:${step}`)).not.toContain(
            "milestone limits:",
          );
        }
      },
    });
  });
});

describe("QA contract breaches", () => {
  it("raises the last-call signal when QA changes after its own requests are spent", () => {
    const reduction = reduceTask(
      task("a"),
      [
        qaRecord(1, 1, "changes", ["task.txt:1 needs work"]),
        qaRecord(2, 2, "changes", ["task.txt:1 still needs work"]),
        qaRecord(3, 3, "changes", ["task.txt:1 needs work"]),
      ],
      DEFAULT_FLOWS["implement-review"]!,
    );
    expect(reduction.phase).toBe("stopped-task-settler");
    expect(reduction.park).toBeUndefined();
    expect(reduction.pendingSignal).toEqual({
      kind: "invalid-outcome",
      evidence: "qa changes on the last acceptance call: qa",
    });
  });

  it("signals a QA change with no findings instead of sending an empty fix or parking", () => {
    const reduction = reduceTask(
      task("a"),
      [qaRecord(1, 1, "changes", [])],
      DEFAULT_FLOWS["implement-review"]!,
    );
    expect(reduction.phase).toBe("stopped-task-settler");
    expect(reduction.park).toBeUndefined();
    expect(reduction.pendingSignal).toEqual({
      kind: "invalid-outcome",
      evidence: "qa changes without findings: qa",
    });
  });
});
