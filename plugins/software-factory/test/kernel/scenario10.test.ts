import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { causeText, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  scriptSettler,
  scriptStallJudgedNothing,
  scriptStallLeave,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

const FINDINGS =
  "1. src/x.ts:41 needs a null check\n2. test/y.ts:9 asserts nothing";

describe("KERNEL0 scenario 10 — review reply round-trip", () => {
  kERNEL0Scenario10ReviewReplyRoundPart1();
  kERNEL0Scenario10ReviewReplyRoundPart2();
  kERNEL0Scenario10ReviewReplyRoundPart3();
});

function kERNEL0Scenario10ReviewReplyRoundPart1() {
  it("answers a changes review with replies and no diff, then the next review approves", async () => {
    const replies = [
      {
        finding: 1,
        reply: "The null check is already at src/x.ts:41; no change needed.",
      },
      {
        finding: 2,
        reply: "The test asserts the failure path at test/y.ts:9.",
      },
    ];
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "implemented",
              changeSummary: "add task.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: FINDINGS,
              verdict: "changes",
              changeSummary: "request changes",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "replied without a change",
              changeSummary: "reply to findings",
              replies,
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "both findings answered",
              verdict: "approve",
              changeSummary: "approve task.txt",
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: ({ dispatch: result, records, state, harness, repo }) => {
        expect(result.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("merged");
        expect(state.tasks.task!.park).toBeUndefined();
        expect(
          records.filter((r) => r.slug === "task" && r.step === "park"),
        ).toEqual([]);

        const implement = records
          .filter((r) => r.slug === "task" && r.step === "implement")
          .sort((a, b) => a.seq - b.seq);
        expect(implement).toHaveLength(2);
        expect(implement[1]!.commit).toBe(implement[0]!.commit);
        expect(implement[1]!.outcome?.replies).toEqual(replies);

        const reviewPrompt = promptWithFolder(harness.calls[5]!);
        expect(reviewPrompt).toContain(FINDINGS);
        for (const { finding, reply } of replies) {
          expect(reviewPrompt).toContain(`finding ${finding}`);
          expect(reviewPrompt).toContain(reply);
        }
        expect(repo.git(["show", "factory/demo:task.txt"]).stdout.trim()).toBe(
          "v1",
        );
      },
    });
  });
}

function kERNEL0Scenario10ReviewReplyRoundPart2() {
  it("sends a changes fix with neither a diff nor replies to the settler", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "implemented",
              changeSummary: "add task.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: FINDINGS,
              verdict: "changes",
              changeSummary: "request changes",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "nothing to report",
              changeSummary: "no changes",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "nothing to report",
              changeSummary: "no changes",
            }),
          );
          return fakeTurnResult(req);
        });
        scriptSettler(harness, {
          summary: "the fix neither changed nor answered",
          verdict: "reject",
        });
        scriptStallLeave(harness, ["task"]);
      },
      assert: ({ dispatch: result, records, state }) => {
        expect(result.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("parked");
        expect(causeText(state.tasks.task!.cause)).toContain(
          "the fix neither changed nor answered",
        );
        expect(
          records.filter(
            (r) =>
              r.slug === "task" &&
              r.step === "stopped-task-settler" &&
              r.endedAt,
          ),
        ).toHaveLength(1);
        expect(
          records.filter((r) => r.slug === "task" && r.step === "review"),
        ).toHaveLength(1);
        expect(
          records.filter((r) => r.slug === "task" && r.step === "implement"),
        ).toHaveLength(3);
      },
    });
  });
}

function kERNEL0Scenario10ReviewReplyRoundPart3() {
  it("bounds a reply ping-pong by the change-request bound and ships its last call", async () => {
    await runDispatchScenario({
      repo: {
        process: {
          flows: {
            "implement-review": {
              steps: [
                { id: "qa", enabled: false },
                {
                  id: "implement",
                  prompt: "implementer",
                  schema: "implement",
                  alias: "implementer",
                },
                {
                  id: "review",
                  prompt: "reviewer",
                  alias: "reviewer",
                  review: true,
                  changeRequests: 1,
                },
              ],
            },
          },
        },
      },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        scriptStallJudgedNothing(harness);
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "implemented",
              changeSummary: "add task.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: FINDINGS,
              verdict: "changes",
              changeSummary: "request changes",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "replied without a change",
              changeSummary: "reply to findings",
              replies: [
                { finding: 1, reply: "already checked" },
                { finding: 2, reply: "already asserted" },
              ],
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "1. one finding remains; shipping with it recorded",
              verdict: "approve",
              changeSummary: "approve with recorded concern",
              concerns: [
                {
                  kind: "uncertainty",
                  text: "one finding remains",
                },
              ],
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: ({ dispatch: result, records, state, harness }) => {
        expect(result.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("merged");
        expect(harness.calls).toHaveLength(5);
        expect(
          records.filter((r) => r.slug === "task" && r.step === "implement"),
        ).toHaveLength(2);
        const debt = records.find(
          (r) => r.slug === "task" && r.step === "debt",
        );
        expect(debt?.outcome?.concerns[0]?.text).toBe("one finding remains");
      },
    });
  });
}
