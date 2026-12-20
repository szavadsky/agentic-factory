import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import { causeText, task } from "./helpers.js";
import { scriptDecider, scriptStallLeave, whenTurn } from "./s2-helpers.js";
import {
  runDispatchScenario,
  scriptReviewApprove,
} from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

const TASK_BRANCH = "factory-task/demo/task";

function registerAgentContainmentPart1(): void {
  it("parks a turn that writes outside its worktree and switches branch when the decider rejects the rogue branch", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness, { repo, checkout }) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(checkout, "OUTSIDE.txt"), "rogue\n");
          repo.git(["checkout", "-b", "rogue"], { cwd: req.cwd! });
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n");
          ctx.writeOutcome(
            outcome({ summary: "implemented", changeSummary: "add task.txt" }),
          );
          return fakeTurnResult(req);
        });
        scriptDecider(harness, {
          verdict: "reject",
          summary: "rogue branch and outside write stand",
        });
        scriptStallLeave(harness, ["task"]);
      },
      assert: ({
        dispatch,
        records,
        repo,
        runtime,
        state,
        harness,
        checkout,
      }) => {
        const steps = (step: string) => records.filter((r) => r.step === step);
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("parked");
        const cause = causeText(state.tasks.task!.cause);
        expect(cause).toContain("containment:");
        expect(cause).toContain('is on "rogue"');
        expect(cause).toContain(`not the task branch "${TASK_BRANCH}"`);
        expect(cause).toContain("rogue branch and outside write stand");
        expect(cause).not.toContain("files changed outside the worktree");
        const incident = records.find((r) => r.step === "containment")!;
        expect(incident.cause?.kind).toBe("outside-change");
        expect(incident.cause?.detail).toContain(checkout);
        expect(incident.cause?.detail).toContain("OUTSIDE.txt");
        expect(steps("decide")).toHaveLength(1);
        expect(steps("decide")[0]!.outcome?.verdict).toBe("reject");
        expect(steps("park")).toHaveLength(1);
        expect(steps("park")[0]!.cause?.kind).toBe("containment");
        expect(harness.calls.length).toBe(3);
        expect(steps("merge")).toHaveLength(0);
        expect(fs.existsSync(path.join(checkout, "OUTSIDE.txt"))).toBe(true);
        expect(fs.existsSync(path.join(checkout, "task.txt"))).toBe(false);
        const worktree = taskWorktreePath(runtime, "task");
        expect(
          repo
            .git(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: worktree })
            .stdout.trim(),
        ).toBe("rogue");
        expect(
          repo.git(["show", `${TASK_BRANCH}:task.txt`], { allowFail: true })
            .code,
        ).not.toBe(0);
      },
    });
  }, 60_000);
}

function registerAgentContainmentPart10(): void {
  it("a decider changes verdict sends a breaching turn back inside its worktree, and the outside write stays one incident", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness, { repo, checkout }) => {
        harness.script(
          (req, ctx) => {
            repo.git(["checkout", "-b", "rogue"], { cwd: req.cwd! });
            fs.writeFileSync(path.join(checkout, "OUTSIDE.txt"), "rogue\n");
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n");
            ctx.writeOutcome(
              outcome({
                summary: "implemented",
                changeSummary: "add task.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "task", step: "implement" }) },
        );
        scriptDecider(harness, {
          verdict: "changes",
          summary: "return to the task branch; keep writes inside the worktree",
        });
        harness.script(
          (req, ctx) => {
            repo.git(["checkout", "factory-task/demo/task"], { cwd: req.cwd! });
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task-fixed\n");
            ctx.writeOutcome(
              outcome({
                summary: "implemented",
                changeSummary: "add task.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "task", step: "implement" }) },
        );
        scriptReviewApprove(harness);
        scriptStallLeave(harness, ["task"]);
      },
      assert: ({ records, state, checkout }) => {
        const byKind = (kind: string) =>
          records.filter((r) => r.cause?.kind === kind);
        const steps = (step: string) => records.filter((r) => r.step === step);
        expect(state.tasks.task!.status).toBe("merged");
        expect(fs.readFileSync(path.join(checkout, "task.txt"), "utf8")).toBe(
          "task-fixed\n",
        );
        expect(steps("park")).toHaveLength(0);
        expect(steps("decide")).toHaveLength(1);
        expect(steps("decide")[0]!.outcome?.verdict).toBe("changes");
        expect(steps("decide")[0]!.outcome?.summary).toBe(
          "return to the task branch; keep writes inside the worktree",
        );
        expect(steps("containment")).toHaveLength(1);
        expect(byKind("outside-change")).toHaveLength(1);
        expect(steps("containment")[0]!.cause?.detail).toContain("OUTSIDE.txt");
      },
    });
  }, 60_000);
}

function registerAgentContainmentPart11(): void {
  it.skipIf(process.platform === "win32")(
    "a decider approve lands a branch-switching turn's work and does not re-raise the same finding",
    async () => {
      await runDispatchScenario({
        tasks: [task("task", { scope: ["task.txt"] })],
        script: (harness, { repo, checkout }) => {
          harness.script((req, ctx) => {
            fs.writeFileSync(path.join(checkout, "OUTSIDE.txt"), "rogue\n");
            repo.git(["checkout", "-b", "rogue"], { cwd: req.cwd! });
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n");
            ctx.writeOutcome(
              outcome({
                summary: "implemented",
                changeSummary: "add task.txt",
              }),
            );
            return fakeTurnResult(req);
          });
          scriptDecider(harness, {
            verdict: "approve",
            summary: "rogue branch accepted; the work stands",
          });
          scriptReviewApprove(harness);
          scriptStallLeave(harness, ["task"]);
        },
        assert: ({ records, state, checkout }) => {
          const byKind = (kind: string) =>
            records.filter((r) => r.cause?.kind === kind);
          const steps = (step: string) =>
            records.filter((r) => r.step === step);
          expect(state.tasks.task!.status).toBe("merged");
          expect(fs.readFileSync(path.join(checkout, "task.txt"), "utf8")).toBe(
            "task\n",
          );
          expect(steps("containment")).toHaveLength(1);
          expect(byKind("outside-change")).toHaveLength(1);
          expect(byKind("containment")).toHaveLength(1);
          expect(steps("decide")).toHaveLength(1);
          expect(steps("decide")[0]!.outcome?.verdict).toBe("approve");
          expect(steps("park")).toHaveLength(0);
        },
      });
    },
    120_000,
  );
}

function registerAgentContainmentPart12(): void {
  it("parks a branch-switching breaching turn and keeps one outside-change incident", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness, { repo, checkout }) => {
        harness.script((req, ctx) => {
          repo.git(["checkout", "-b", "rogue"], { cwd: req.cwd! });
          fs.writeFileSync(path.join(checkout, "OUTSIDE.txt"), "rogue\n");
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n");
          ctx.writeOutcome(
            outcome({
              summary: "implemented",
              changeSummary: "add task.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        scriptStallLeave(harness, ["task"]);
      },
      assert: ({
        dispatch,
        records,
        repo,
        runtime,
        state,
        harness,
        checkout,
      }) => {
        const byKind = (kind: string) =>
          records.filter((r) => r.cause?.kind === kind);
        const steps = (step: string) => records.filter((r) => r.step === step);
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("parked");
        const cause = causeText(state.tasks.task!.cause);
        expect(cause).toContain("containment:");
        expect(cause).toContain('is on "rogue"');
        expect(cause).toContain(`not the task branch "${TASK_BRANCH}"`);
        expect(steps("decide")).toHaveLength(1);
        expect(steps("merge")).toHaveLength(0);
        expect(steps("park")).toHaveLength(1);
        expect(steps("park")[0]!.cause?.kind).toBe("containment");
        expect(steps("containment")).toHaveLength(1);
        expect(byKind("outside-change")).toHaveLength(1);
        expect(steps("containment")[0]!.cause?.detail).toContain("OUTSIDE.txt");
        expect(harness.calls.length).toBe(3);
        expect(fs.existsSync(path.join(checkout, "OUTSIDE.txt"))).toBe(true);
        expect(fs.existsSync(path.join(checkout, "task.txt"))).toBe(false);
        const worktree = taskWorktreePath(runtime, "task");
        expect(
          repo
            .git(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: worktree })
            .stdout.trim(),
        ).toBe("rogue");
        expect(
          repo.git(["show", `${TASK_BRANCH}:task.txt`], { allowFail: true })
            .code,
        ).not.toBe(0);
      },
    });
  }, 60_000);
}

describe("agent containment", () => {
  registerAgentContainmentPart1();

  registerAgentContainmentPart10();

  registerAgentContainmentPart11();

  registerAgentContainmentPart12();
});
