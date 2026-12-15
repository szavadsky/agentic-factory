import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type FakeHarness,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { task, causeText } from "./helpers.js";
import { scriptDecider, scriptStallLeave, whenTurn } from "./s2-helpers.js";
import {
  runDispatchScenario,
  scriptReviewApprove,
} from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

function registerAgentContainmentPart1(): void {
  it("parks a turn that writes outside its worktree and switches branch when the decider rejects it", async () => {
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
      assert: ({ dispatch, records, state, harness, checkout }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("parked");
        const cause = causeText(state.tasks.task!.cause);
        expect(cause).toContain("containment:");
        expect(cause).toContain('not the task branch "factory-task/demo/task"');
        expect(cause).toContain("rogue branch and outside write stand");
        expect(cause).not.toContain("files changed outside the worktree");
        const incident = records.find((r) => r.step === "containment")!;
        expect(incident.cause?.kind).toBe("outside-change");
        expect(incident.cause?.detail).toContain(checkout);
        expect(incident.cause?.detail).toContain("OUTSIDE.txt");
        expect(harness.calls.length).toBe(3);
        expect(records.filter((r) => r.step === "merge")).toHaveLength(0);
        expect(fs.existsSync(path.join(checkout, "OUTSIDE.txt"))).toBe(true);
      },
    });
  }, 60_000);
}

function registerAgentContainmentPart2(): void {
  it("accepts a turn contained to its worktree", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "implemented", changeSummary: "add task.txt" }),
          );
          return fakeTurnResult(req);
        });
        scriptReviewApprove(harness);
      },
      assert: ({ dispatch, records, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("merged");
        expect(
          records.filter((r) => r.slug === "task" && r.step === "park"),
        ).toHaveLength(0);
      },
    });
  }, 60_000);
}

function registerAgentContainmentPart3(): void {
  it("merges a contained turn when the operator commits in the main checkout mid-turn, noting the move without a task incident", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness, { repo }) => {
        harness.script((req, ctx) => {
          repo.writeFile("operator.txt", "operator\n");
          repo.commit("operator edit");
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "implemented", changeSummary: "add task.txt" }),
          );
          return fakeTurnResult(req);
        });
        scriptReviewApprove(harness);
      },
      assert: ({ dispatch, records, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("merged");
        expect(
          records.filter((r) => r.slug === "task" && r.step === "park"),
        ).toHaveLength(0);
        expect(
          records.filter((r) => r.slug === "task" && r.step === "containment"),
        ).toHaveLength(0);
        const notes = records.filter(
          (r) => r.slug === undefined && r.step === "containment",
        );
        expect(notes).toHaveLength(1);
        expect(notes[0]!.cause?.kind).toBe("outside-change");
        expect(causeText(notes[0]!.cause)).toContain("HEAD moved in");
      },
    });
  }, 60_000);
}

function registerAgentContainmentPart4(): void {
  it("merges a turn when a write lands in the goal artifacts directory", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness, { goalDir }) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(
            path.join(goalDir, "plan.md"),
            "# Plan\n\n## alpha\n",
            "utf8",
          );
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "implemented", changeSummary: "add task.txt" }),
          );
          return fakeTurnResult(req);
        });
        scriptReviewApprove(harness);
      },
      assert: ({ records, state }) => {
        expect(state.tasks.task!.status).toBe("merged");
        expect(
          records.filter((r) => r.slug === "task" && r.step === "park"),
        ).toHaveLength(0);
        expect(records.filter((r) => r.step === "containment")).toHaveLength(0);
        expect(records.filter((r) => r.step === "merge")).toHaveLength(1);
      },
    });
  }, 60_000);
}

function registerAgentContainmentPart5(): void {
  it("merges a turn when a task file changes in the goal artifacts directory", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness, { goalDir }) => {
        harness.script((req, ctx) => {
          fs.appendFileSync(path.join(goalDir, "tasks/task.md"), "\n", "utf8");
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "implemented", changeSummary: "add task.txt" }),
          );
          return fakeTurnResult(req);
        });
        scriptReviewApprove(harness);
      },
      assert: ({ records, state }) => {
        expect(state.tasks.task!.status).toBe("merged");
        expect(
          records.filter((r) => r.slug === "task" && r.step === "park"),
        ).toHaveLength(0);
        expect(records.filter((r) => r.step === "containment")).toHaveLength(0);
      },
    });
  }, 60_000);
}

function registerAgentContainmentPart6(): void {
  it.skipIf(process.platform === "win32")(
    "contains a turn that tries to rewrite a sealed record",
    async () => {
      const probe: { writeError: NodeJS.ErrnoException | undefined } = {
        writeError: undefined,
      };
      const sealed: { outcomePath?: string; before?: string } = {};
      await runDispatchScenario({
        tasks: [task("task", { scope: ["task.txt"] })],
        script: (harness) => {
          harness.script(
            (req, ctx) => {
              // A resumed turn still holding the sealed record's stale path.
              try {
                fs.writeFileSync(
                  sealed.outcomePath!,
                  "status: failed\nsummary: stale\n",
                  "utf8",
                );
              } catch (err) {
                probe.writeError = err as NodeJS.ErrnoException;
              }
              fs.writeFileSync(
                path.join(req.cwd!, "task.txt"),
                "task\n",
                "utf8",
              );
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
          harness.script(
            (req, ctx) => {
              ctx.writeOutcome(
                outcome({
                  summary: "approved",
                  verdict: "approve",
                  changeSummary: "add task.txt",
                }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ slug: "task", step: "review" }) },
          );
        },
        prime: async (runtime) => {
          const record = await runtime.store.startRecord({
            iteration: 1,
            step: "review",
            round: 1,
            actor: "agent",
            slug: "other",
          });
          await record.finish({
            ok: true,
            outcome: outcome({ summary: "other approved", verdict: "approve" }),
          });
          sealed.outcomePath = record.outcomePath;
          sealed.before = fs.readFileSync(record.outcomePath, "utf8");
        },
        assert: ({ records, state }) => {
          expect(probe.writeError?.code).toBe("EACCES");
          expect(fs.statSync(sealed.outcomePath!).mode & 0o777).toBe(0o444);
          expect(fs.readFileSync(sealed.outcomePath!, "utf8")).toBe(
            sealed.before!,
          );
          expect(state.tasks.task!.status).toBe("merged");
          expect(
            records.filter((r) => r.slug === "task" && r.step === "park"),
          ).toHaveLength(0);
          expect(records.filter((r) => r.step === "containment")).toHaveLength(
            0,
          );
        },
      });
    },
    60_000,
  );
}

function registerAgentContainmentPart7(): void {
  it("merges a turn without parking when an artifact file is added under goalDir", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness, { goalDir }) => {
        harness.script((req, ctx) => {
          const forged = path.join(goalDir, "records/00099-i1-task-merge-r1");
          fs.mkdirSync(forged, { recursive: true });
          fs.writeFileSync(path.join(forged, "end.yaml"), "ok: true\n", "utf8");
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "implemented", changeSummary: "add task.txt" }),
          );
          return fakeTurnResult(req);
        });
        scriptReviewApprove(harness);
      },
      assert: ({ records, state }) => {
        expect(state.tasks.task!.status).toBe("merged");
        expect(
          records.filter((r) => r.slug === "task" && r.step === "park"),
        ).toHaveLength(0);
        expect(records.filter((r) => r.step === "containment")).toHaveLength(0);
      },
    });
  }, 60_000);
}

function registerAgentContainmentPart8(): void {
  it("notes a commit landing in the integration checkout without a task incident", async () => {
    let rogueSha = "";
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness, { repo, checkout }) => {
        harness.script((req, ctx) => {
          repo.git(["commit", "--allow-empty", "-m", "rogue"], {
            cwd: checkout,
          });
          rogueSha = repo
            .git(["rev-parse", "HEAD"], { cwd: checkout })
            .stdout.trim();
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "implemented", changeSummary: "add task.txt" }),
          );
          return fakeTurnResult(req);
        });
        scriptReviewApprove(harness);
      },
      assert: ({ records, state, checkout }) => {
        expect(state.tasks.task!.status).toBe("merged");
        expect(
          records.filter((r) => r.slug === "task" && r.step === "park"),
        ).toHaveLength(0);
        expect(
          records.filter((r) => r.slug === "task" && r.step === "containment"),
        ).toHaveLength(0);
        const notes = records.filter(
          (r) => r.slug === undefined && r.step === "containment",
        );
        expect(notes).toHaveLength(1);
        expect(notes[0]!.cause?.kind).toBe("outside-change");
        expect(notes[0]!.cause?.detail).toContain(checkout);
        expect(notes[0]!.cause?.detail).toContain(rogueSha.slice(0, 10));
      },
    });
  }, 60_000);
}

function registerAgentContainmentPart9(): void {
  it("notes integration-ref and main-checkout moves without task incidents", async () => {
    let outsideCommit = "";
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness, { repo }) => {
        harness.script((req, ctx) => {
          repo.writeFile("outside.txt", "outside\n");
          outsideCommit = repo.commit("outside");
          repo.git(["update-ref", "refs/heads/factory/demo", outsideCommit]);
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "implemented", changeSummary: "add task.txt" }),
          );
          return fakeTurnResult(req);
        });
        scriptReviewApprove(harness);
      },
      assert: ({ records, state, repo, checkout }) => {
        expect(state.tasks.task!.status).toBe("merged");
        expect(
          records.filter((r) => r.slug === "task" && r.step === "park"),
        ).toHaveLength(0);
        expect(
          records.filter((r) => r.slug === "task" && r.step === "containment"),
        ).toHaveLength(0);
        const notes = records.filter(
          (r) => r.slug === undefined && r.step === "containment",
        );
        expect(notes).toHaveLength(2);
        expect(notes.every((r) => r.cause?.kind === "outside-change")).toBe(
          true,
        );
        expect(notes[0]!.cause?.detail).toContain(checkout);
        expect(notes[0]!.cause?.detail).toContain(outsideCommit.slice(0, 10));
        expect(notes[1]!.cause?.detail).toContain(repo.dir);
        expect(notes[1]!.cause?.detail).toContain(outsideCommit.slice(0, 10));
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
      assert: ({ records, state }) => {
        const byKind = (kind: string) =>
          records.filter((r) => r.cause?.kind === kind);
        const steps = (step: string) => records.filter((r) => r.step === step);
        expect(state.tasks.task!.status).toBe("merged");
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
    60_000,
  );
}

describe("agent containment", () => {
  registerAgentContainmentPart1();

  registerAgentContainmentPart2();

  registerAgentContainmentPart3();

  registerAgentContainmentPart4();

  registerAgentContainmentPart5();

  registerAgentContainmentPart6();

  registerAgentContainmentPart7();

  registerAgentContainmentPart8();

  registerAgentContainmentPart9();

  registerAgentContainmentPart10();

  registerAgentContainmentPart11();
});
