import { describe, expect, it } from "bun:test";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { promptVars } from "../../src/kernel/flow-context.js";
import { formatFixDispositions } from "../../src/kernel/record.js";
import { rec, task } from "./helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function registerFixDispositionsCarryPart1(): void {
  it("carries the current fix round's dispositions into fix_dispositions", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const taskFile = task("alpha", { scope: ["alpha-area"] });
      const flow = runtime.configs.process.flows["implement-review"]!;
      const dispositions =
        "F1 fixed in src/x.ts:41; F2 out of scope per done-when";
      const replies = [
        { finding: 1, reply: "null check added at src/x.ts:41" },
        { finding: 2, reply: "the assertion moves to test/y.ts:9" },
      ];
      const records = [
        rec(1, { slug: "alpha", step: "implement", round: 1 }),
        rec(2, {
          slug: "alpha",
          step: "review",
          round: 1,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "1. src/x.ts:41 needs a null check",
            verdict: "changes",
          }),
        }),
        rec(3, {
          slug: "alpha",
          step: "implement",
          round: 2,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: dispositions,
            replies,
          }),
        }),
      ];
      const vars = promptVars(
        runtime,
        taskFile,
        "/worktrees/demo-tasks/alpha",
        records,
        2,
        flow,
      );
      expect(vars.fix_dispositions).toContain(dispositions);
      for (const reply of replies) {
        expect(vars.fix_dispositions).toContain(
          `finding ${reply.finding}: ${reply.reply}`,
        );
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerFixDispositionsCarryPart2(): void {
  it("renders each reply by its finding number after the fix summary", () => {
    const summary = "replied without a change";
    const text = formatFixDispositions(
      outcome({
        ending: { ending: "integrate" },
        summary,
        replies: [
          { finding: 1, reply: "already guarded" },
          { finding: 2, reply: "already asserted" },
        ],
      }),
    );
    expect(text).toBe(
      "replied without a change\n- finding 1: already guarded\n- finding 2: already asserted",
    );
  });
}

function registerFixDispositionsCarryPart3(): void {
  it("leaves fix_dispositions empty without a current-round fix", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const taskFile = task("alpha", { scope: ["alpha-area"] });
      const flow = runtime.configs.process.flows["implement-review"]!;
      const first = [
        rec(1, {
          slug: "alpha",
          step: "implement",
          round: 1,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "implemented",
          }),
        }),
      ];
      const round1 = promptVars(
        runtime,
        taskFile,
        "/worktrees/demo-tasks/alpha",
        first,
        1,
        flow,
      );
      expect(round1.fix_dispositions).toBe("");
      const stale = promptVars(
        runtime,
        taskFile,
        "/worktrees/demo-tasks/alpha",
        first,
        2,
        flow,
      );
      expect(stale.fix_dispositions).toBe("");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerFixDispositionsCarryPart4(): void {
  it("annotates the reply when the answering turn round shifts past review.round + 1", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const taskFile = task("alpha", { scope: ["alpha-area"] });
      const flow = runtime.configs.process.flows["implement-review"]!;
      const records = [
        rec(1, {
          slug: "alpha",
          step: "implement",
          round: 1,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "implemented",
          }),
        }),
        rec(2, {
          slug: "alpha",
          step: "review",
          round: 1,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "needs work",
            verdict: "changes",
            findings: ["src/x.ts:41 needs a null check"],
            concerns: [
              {
                kind: "risk",
                text: "null check may race retries",
                evidence: "src/x.ts:41",
              },
            ],
          }),
        }),
        rec(3, {
          slug: "alpha",
          step: "implement",
          round: 3,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "replied without a change",
            replies: [
              {
                finding: 2,
                reply: "guarded by the retry bound at src/x.ts:52",
              },
            ],
          }),
        }),
      ];
      const vars = promptVars(
        runtime,
        taskFile,
        "/worktrees/demo-tasks/alpha",
        records,
        3,
        flow,
        undefined,
        "review",
      );
      expect(vars.fix_dispositions).toContain(
        "- finding 2 (concern [risk] null check may race retries (src/x.ts:41)): guarded by the retry bound at src/x.ts:52",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

describe("fix dispositions carry", () => {
  registerFixDispositionsCarryPart1();

  registerFixDispositionsCarryPart2();

  registerFixDispositionsCarryPart3();
  registerFixDispositionsCarryPart4();
});
