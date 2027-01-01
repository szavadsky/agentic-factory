import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { Caps } from "../../src/harness/types.js";
import { formatCause } from "../../src/kernel/cause.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { RESUME_FALLBACK_STEP } from "../../src/kernel/flow-context-sessions.js";
import { scriptFix } from "./e2e-helpers.js";
import { followUpFlow, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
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

/** A harness whose capability probe throws; its turns run as the fake's. */
class ProbeFailsHarness extends FakeHarness {
  override async caps(): Promise<Caps> {
    throw new Error("capability probe unavailable");
  }
}

const strongAliases = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
  "implementer-strong": { harness: "fake", model: "fake-strong" },
  "reviewer-strong": { harness: "fake", model: "fake-review-strong" },
};

function registerFixRoundFollowUpModesPart4(): void {
  it("different-model keepSession resumes the same-harness compacted transcript", async () => {
    await runDispatchScenario({
      repo: {
        process: followUpFlow({
          mode: "different-model",
          alias: "implementer-strong",
          keepSession: true,
        }),
        aliases: strongAliases,
      },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => scriptFix(harness),
      assert: ({ harness, records }) => {
        const implement = records
          .filter((r) => r.slug === "task" && r.step === "implement")
          .sort((a, b) => a.seq - b.seq);
        const review = records
          .filter((r) => r.slug === "task" && r.step === "review")
          .sort((a, b) => a.seq - b.seq);
        expect(implement.map((r) => r.alias)).toEqual([
          "implementer",
          "implementer-strong",
        ]);
        expect(harness.calls[2]!.model.id).toBe("fake-strong");
        expect(harness.calls[2]!.session?.id).toBe(implement[0]!.session!.id);
        expect(harness.calls[2]!.session?.compacted).toBe(true);
        // The switch added no compaction: the resumed ref was compacted by the
        // turn that ended it, and each non-terminal turn still compacts its
        // own session. The terminal review[1] turn needs no compaction, as
        // no follow-up turn resumes its session.
        const taskSessionIds = new Set(
          [...implement, ...review].map((r) => r.session!.id),
        );
        expect(
          harness.compactions
            .filter((c) => taskSessionIds.has(c.id))
            .map((c) => c.id),
        ).toEqual([
          implement[0]!.session!.id,
          review[0]!.session!.id,
          implement[1]!.session!.id,
        ]);
      },
    });
  });

  it("different-model keepSession starts de novo with a record when the harness cannot switch models", async () => {
    const { repo, goal } = setupFlowRepo({
      process: followUpFlow({
        mode: "different-model",
        alias: "implementer-strong",
        keepSession: true,
      }),
      aliases: strongAliases,
    });
    try {
      const harness = new FakeHarness({
        id: "fake",
        caps: { resumeAcrossModels: false },
      });
      scriptFix(harness);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("task", { scope: ["task.txt"] }));
      await runDispatch(runtime, { iteration: 1 });

      expect(harness.calls[2]!.model.id).toBe("fake-strong");
      expect(harness.calls[2]!.session).toBeUndefined();
      const fallback = (await runtime.store.listRecords()).filter(
        (r) => r.slug === "task" && r.step === RESUME_FALLBACK_STEP,
      );
      expect(fallback).toHaveLength(1);
      const cause = formatCause(fallback[0]!.cause!);
      expect(cause).toContain("fake-impl");
      expect(cause).toContain("fake-strong");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("different-model keepSession starts de novo with a record when the capability probe throws", async () => {
    const { repo, goal } = setupFlowRepo({
      process: followUpFlow({
        mode: "different-model",
        alias: "implementer-strong",
        keepSession: true,
      }),
      aliases: strongAliases,
    });
    try {
      const harness = new ProbeFailsHarness({ id: "fake" });
      scriptFix(harness);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("task", { scope: ["task.txt"] }));
      await runDispatch(runtime, { iteration: 1 });

      expect(harness.calls[2]!.model.id).toBe("fake-strong");
      expect(harness.calls[2]!.session).toBeUndefined();
      const fallback = (await runtime.store.listRecords()).filter(
        (r) => r.slug === "task" && r.step === RESUME_FALLBACK_STEP,
      );
      const causes = fallback.map((r) => formatCause(r.cause!));
      expect(causes).toHaveLength(2);
      expect(
        causes.every((c) => c.includes("capability probe unavailable")),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerFixRoundFollowUpModesPart5(): void {
  it("honours followUp per step: the review switch leaves the fix on its alias", async () => {
    await runDispatchScenario({
      repo: {
        process: followUpFlow(undefined, {
          mode: "different-model",
          alias: "reviewer-strong",
          keepSession: true,
        }),
        aliases: strongAliases,
      },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => scriptFix(harness),
      assert: ({ harness, records }) => {
        const implement = records
          .filter((r) => r.slug === "task" && r.step === "implement")
          .sort((a, b) => a.seq - b.seq);
        const review = records
          .filter((r) => r.slug === "task" && r.step === "review")
          .sort((a, b) => a.seq - b.seq);
        // The implement step keeps the kernel default: the fix resumes the
        // implementer session on its own alias.
        expect(implement.map((r) => r.alias)).toEqual([
          "implementer",
          "implementer",
        ]);
        expect(harness.calls[2]!.session?.id).toBe(implement[0]!.session!.id);
        // The review step switches model and keeps its own r1 session.
        expect(review.map((r) => r.alias)).toEqual([
          "reviewer",
          "reviewer-strong",
        ]);
        expect(harness.calls[3]!.model.id).toBe("fake-review-strong");
        expect(harness.calls[3]!.session?.id).toBe(review[0]!.session!.id);
        expect(harness.calls[3]!.session?.compacted).toBe(true);
      },
    });
  });
}

function registerWorktreeSetupPart1(): void {
  it("runs the setup step in a fresh worktree before gates", async () => {
    await runDispatchScenario({
      repo: {
        setup: ["printf ready > dependency.txt"],
        gates: [{ id: "dependency", command: "test -f dependency.txt" }],
      },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness, { repo }) => {
        repo.writeFile(".gitignore", "dependency.txt\n");
        repo.commit("ignore setup artifact");
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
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
              summary: "approved",
              verdict: "approve",
              changeSummary: "add task.txt",
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: ({ dispatch, harness, records, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("merged");
        expect(harness.calls.length).toBe(3);
        expect(state.epics).toEqual({});
        expect(state.tasks.task!.epic).toBeUndefined();
        const taskRecords = records.filter((record) => record.slug === "task");
        expect(taskRecords.length).toBeGreaterThan(0);
        expect(taskRecords.map((record) => record.architect)).toEqual(
          taskRecords.map(() => "main"),
        );
      },
    });
  });
}

function registerWorktreeSetupPart2(): void {
  it("records a failed setup with the task's architect without parking or charging a turn", async () => {
    await runDispatchScenario({
      repo: { setup: ["false"], limits: { infraRetrySeconds: 0.001 } },
      tasks: [task("auth.alpha", { scope: ["task.txt"], epic: "auth" })],
      script: (harness) => scriptStallLeave(harness, ["auth.alpha"]),
      assert: ({ dispatch, records, state }) => {
        expect(dispatch.reason).toBe("infra");
        const setupRecords = records.filter(
          (record) => record.slug === "auth.alpha" && record.step === "setup",
        );
        expect(setupRecords.length).toBeGreaterThanOrEqual(1);
        expect(setupRecords.every((r) => r.ok === false)).toBe(true);
        expect(setupRecords.every((r) => r.cause?.kind === "setup")).toBe(true);
        expect(setupRecords.every((r) => r.architect === "auth")).toBe(true);
        expect(
          records.some(
            (record) => record.slug === "auth.alpha" && record.step === "park",
          ),
        ).toBe(false);
        expect(state.tasks["auth.alpha"]?.turns).toBe(0);
      },
    });
  });
}

describe("fix-round follow-up modes", () => {
  registerFixRoundFollowUpModesPart4();

  registerFixRoundFollowUpModesPart5();
});

describe("worktree setup", () => {
  registerWorktreeSetupPart1();

  registerWorktreeSetupPart2();
});

describe("checks step bound and last call", () => {
  it("honors checks step changeRequests: 1 by rendering last call on the 2nd fix turn and parking on 2nd failure", async () => {
    const prompts: string[] = [];
    const turn =
      (file: string, content: string, summary: string): FakeTurnHandler =>
      (req, ctx) => {
        prompts.push(promptWithFolder(req));
        fs.writeFileSync(path.join(req.cwd!, file), content, "utf8");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary,
            changeSummary: `add ${file}`,
          }),
        );
        return fakeTurnResult(req);
      };
    await runDispatchScenario({
      repo: { gates: [{ id: "unit", command: "test ! -f broken.txt" }] },
      tasks: [
        task("task", { scope: ["broken.txt", "fix-1.txt", "fix-2.txt"] }),
      ],
      script: (harness, { repo }) => {
        repo.writeFile(
          ".factory/process.yaml",
          [
            "flows:",
            "  implement-review:",
            "    steps:",
            "      - id: implement",
            "        prompt: implementer",
            "        schema: implement",
            "        alias: implementer",
            "      - id: checks",
            "        changeRequests: 1",
            "      - id: review",
            "        prompt: reviewer",
            "        alias: reviewer",
            "        review: true",
            "",
          ].join("\n"),
        );
        // Initial turn creates broken.txt; the first red goes to the settler,
        // whose changes grants the fix budget for fix 1 and fix 2 (last call).
        harness.script(turn("broken.txt", "bad\n", "wrote broken"));
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "the unit gate is broken by the task",
                verdict: "changes",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "stopped-task-settler" }) },
        );
        harness.script(turn("fix-1.txt", "f1\n", "fix 1"));
        harness.script(turn("fix-2.txt", "f2\n", "fix 2"));
        scriptSettler(harness, {
          summary:
            "the red repeats after the last gate fix; keep the branch parked",
          verdict: "reject",
        });
        scriptStallLeave(harness, ["task"]);
      },
      assert: ({ dispatch, runtime, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("parked");
        expect(state.tasks.task!.cause?.kind).toBe("gates");
        expect(formatCause(state.tasks.task!.cause!)).toContain("unit");

        // Initial + Fix 1 + Fix 2 = 3 turns
        const lastCallText = runtime.prompts
          .render("gate-last-call", {})
          .trim();
        expect(prompts).toHaveLength(3);
        expect(prompts[1]).not.toContain(lastCallText);
        expect(prompts[2]).toContain(lastCallText);
      },
    });
  });
});
