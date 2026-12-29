import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { outcomeExampleVar } from "../../src/kernel/outcome-example.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { implementerTurn } from "./e2e-helpers.js";
import { task } from "./helpers.js";
import { folderOf, promptWithFolder } from "./launch-folder-helpers.js";
import {
  type DispatchScenarioResult,
  runDispatchScenario,
} from "./scenario-helpers.js";
import { makeTestEnv, outcome } from "./test-env.js";

const implementerVars = {
  task_path: "/g/tasks/a.md",
  report_path: "",
  front_pack: "",
  worktree: "/wt/a",
  resume_note: "",
  setup_command: "none",
  gate_commands: "none",
  base_gates: "not recorded",
  findings: "",
};

const reviewTurnVars = {
  task_path: "/g/tasks/a.md",
  worktree: "/wt/a",
  base_hash: "aaa",
  head_hash: "bbb",
  round: "1",
  max_rounds: "2",
  base_gates: "not recorded",
  prior_findings: "",
  upscope_ask: "",
  last_call: "false",
};

function runtimeFor(fake: FakeHarness, root: string): KernelRuntime {
  return makeTestEnv(root, {
    fake,
    aliases: {
      implementer: { harness: "fake", model: "fake-implementer" },
      reviewer: { harness: "fake", model: "fake-reviewer" },
    },
  });
}

async function setupDirect() {
  const root = makeTmp("factory-unfinished-");
  const fake = new FakeHarness({ id: "fake" });
  const runtime = runtimeFor(fake, root);
  await runtime.store.ensureLayout();
  return { root, fake, runtime };
}

function turn(
  runtime: KernelRuntime,
  root: string,
  extra: {
    unfinishedPrompt?: string;
  } = {},
) {
  return runAgentTurn(runtime, {
    target: {
      ...resolveTurn(runtime, "implementer", "implementer"),
      ...extra,
    },
    cwd: root,
    meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
    vars: implementerVars,
    expectation: "any",
  });
}

function asksNoOutcomeNoEditToFinish(): void {
  it("asks a no-outcome, no-edit turn to finish the task, in the same session", async () => {
    const { root, fake, runtime } = await setupDirect();
    try {
      let askText = "";
      fake.script((req) => fakeTurnResult(req, { text: "planned only" }));
      fake.script((req, ctx) => {
        askText = promptWithFolder(req);
        ctx.writeOutcome({
          ending: { ending: "integrate" },
          summary: "finished",
        });
        return fakeTurnResult(req);
      });

      const result = await turn(runtime, root, {
        unfinishedPrompt: "unfinished-turn",
      });

      expect(fake.calls).toHaveLength(2);
      expect(result.record.asks).toEqual(["unfinished"]);
      expect(askText).toContain(implementerVars.task_path);
      expect(askText).toContain(implementerVars.worktree);
      // One session: the finish ask resumes the turn that explored.
      expect(fake.calls[1]!.session).toBeDefined();
      expect(fake.knownSessions().size).toBe(1);
      expect(result.outcome?.summary).toBe("finished");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function asksAfterPartialEdits(): void {
  it("asks the same finish ask after partial edits, not by the diff", async () => {
    const { root, fake, runtime } = await setupDirect();
    try {
      fake.script((req) => {
        fs.writeFileSync(path.join(req.cwd!, "partial.txt"), "x\n", "utf8");
        return fakeTurnResult(req, { text: "started the edit" });
      });
      fake.script((req, ctx) => {
        ctx.writeOutcome({
          ending: { ending: "integrate" },
          summary: "finished",
        });
        return fakeTurnResult(req);
      });

      const result = await turn(runtime, root, {
        unfinishedPrompt: "unfinished-turn",
      });

      expect(result.record.asks).toEqual(["unfinished"]);
      expect(result.outcome?.ending).toEqual({ ending: "integrate" });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function keepsOutcomeAskForMalformedOutcome(): void {
  it("keeps the outcome-only ask when a malformed outcome was delivered", async () => {
    const { root, fake, runtime } = await setupDirect();
    try {
      let outcomePath = "";
      let askText = "";
      fake.script((req) => {
        outcomePath = req.outcomePath!;
        fs.writeFileSync(req.outcomePath!, "status: [unclosed\nsummary: x\n");
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        askText = promptWithFolder(req);
        ctx.writeOutcome({
          ending: { ending: "integrate" },
          summary: "recovered",
        });
        return fakeTurnResult(req);
      });

      const result = await turn(runtime, root, {
        unfinishedPrompt: "unfinished-turn",
      });

      expect(fake.calls).toHaveLength(2);
      expect(result.record.asks).toEqual(["outcome"]);
      expect(askText).toContain("not valid YAML");
      expect(result.outcome?.summary).toBe("recovered");
      expect(outcomePath).not.toBe("");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function keepsOutcomeAskWhenExpectationFails(): void {
  it("keeps the outcome-only ask when a delivered outcome fails the expectation", async () => {
    const { root, fake, runtime } = await setupDirect();
    try {
      let askText = "";
      fake.script((req, ctx) => {
        ctx.writeOutcome({
          ending: { ending: "integrate" },
          summary: "no verdict yet",
        });
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        askText = promptWithFolder(req);
        ctx.writeOutcome({
          ending: { ending: "integrate" },
          summary: "recovered",
          verdict: "approve",
        });
        return fakeTurnResult(req);
      });

      const result = await runAgentTurn(runtime, {
        target: {
          ...resolveTurn(runtime, "reviewer", "reviewer"),
          unfinishedPrompt: "unfinished-turn",
        },
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "review", round: 1 },
        vars: reviewTurnVars,
        expectation: "review",
      });

      expect(fake.calls).toHaveLength(2);
      expect(result.record.asks).toEqual(["outcome"]);
      expect(askText).toContain("verdict is required");
      expect(result.outcome?.verdict).toBe("approve");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function rendersTodaysAskWithoutUnfinishedPrompt(): void {
  it("renders today's repair ask with its outcome example in the folder", async () => {
    const { root, fake, runtime } = await setupDirect();
    try {
      let outcomePath = "";
      let askText = "";
      fake.script((req) => {
        outcomePath = /- outcome: `([^`]+)`/.exec(req.prompt)?.[1] ?? "";
        return fakeTurnResult(req, { text: "nothing" });
      });
      fake.script((req, ctx) => {
        askText = promptWithFolder(req);
        ctx.writeOutcome({
          ending: { ending: "integrate" },
          summary: "recovered",
        });
        return fakeTurnResult(req);
      });

      const result = await turn(runtime, root);

      expect(result.record.asks).toEqual(["outcome"]);
      const ask = fake.calls[1]!.prompt;
      const folder = folderOf(ask);
      expect(ask).toContain(`Prepared for this turn: \`${folder}\``);
      expect(ask).not.toContain("A complete outcome for this step:");
      expect(outcomePath).not.toBe("");
      expect(askText).toContain(outcomePath);
      expect(askText).toContain(outcomeExampleVar("implementer", "any"));
      expect(askText).toContain(implementerVars.task_path);
      expect(askText).toContain(root);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function showsTheSameOutcomeExampleInTheRepairAsk(): void {
  it("shows the outcome example in the first ask's map and the repair ask's map", async () => {
    const { root, fake, runtime } = await setupDirect();
    try {
      let secondVisible = "";
      fake.script((req) => fakeTurnResult(req, { text: "nothing" }));
      fake.script((req, ctx) => {
        secondVisible = promptWithFolder(req);
        ctx.writeOutcome({
          ending: { ending: "integrate" },
          summary: "recovered",
        });
        return fakeTurnResult(req);
      });

      await turn(runtime, root);

      expect(fake.calls).toHaveLength(2);
      const examples = (text: string) =>
        [...text.matchAll(/```ya?ml\n([\s\S]*?)```/g)]
          .map((match) => match[1]!)
          .filter((block) => /^(?:status|ending):/m.test(block));
      const first = fake.calls[0]!.prompt;
      expect(examples(first)).toHaveLength(0);
      expect(first).toContain(
        path.join(
          folderOf(first),
          "steps",
          "implement",
          "context",
          "outcome_schema.md",
        ),
      );
      const second = fake.calls[1]!.prompt;
      expect(examples(second)).toHaveLength(0);
      expect(second).toContain(
        path.join(
          folderOf(second),
          "steps",
          "implement",
          "context",
          "outcome_schema.md",
        ),
      );
      expect(examples(secondVisible)).toEqual(
        examples(outcomeExampleVar("implementer", "any")),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function sendsNoAskAfterHaltedStop(): void {
  it("sends no ask after a halted stop", async () => {
    const { root, fake, runtime } = await setupDirect();
    try {
      fake.script((req) =>
        fakeTurnResult(req, { stop: { kind: "refusal", details: "no" } }),
      );

      const result = await turn(runtime, root, {
        unfinishedPrompt: "unfinished-turn",
      });

      expect(fake.calls).toHaveLength(1);
      expect(result.record.asks).toBeUndefined();
      expect(result.outcome).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

describe("unfinished implement turn", () => {
  asksNoOutcomeNoEditToFinish();
  asksAfterPartialEdits();
  keepsOutcomeAskForMalformedOutcome();
  keepsOutcomeAskWhenExpectationFails();
  rendersTodaysAskWithoutUnfinishedPrompt();
  showsTheSameOutcomeExampleInTheRepairAsk();
  sendsNoAskAfterHaltedStop();
});

function expectUnfinishedFlow(
  scope: DispatchScenarioResult,
  finishAsk: string,
): void {
  const { repo, runtime, harness, records, state, dispatch } = scope;
  expect(dispatch.reason).toBe("boundary");
  expect(state.tasks.task!.status).toBe("merged");

  const implement = records.find(
    (r) => r.slug === "task" && r.step === "implement",
  )!;
  expect(implement.asks).toEqual(["unfinished"]);
  // Implement, the finish ask, QA and the review.
  expect(harness.calls).toHaveLength(4);
  expect(finishAsk).toContain(runtime.store.tasks.path("task"));
  expect(finishAsk).toContain(
    path.join(path.dirname(runtime.paths.goalCheckout), "demo-tasks", "task"),
  );

  const checks = records.filter(
    (r) => r.slug === "task" && r.step === "checks",
  );
  expect(checks).toHaveLength(1);
  expect(checks[0]!.ok).toBe(true);
  expect(repo.git(["show", "factory/demo:task.txt"]).stdout.trim()).toBe(
    "task.txt",
  );
}

function landsEditsInShippedFlow(): void {
  it("lands the edits made in answer through the commit and the checks", async () => {
    let finishAsk = "";
    await runDispatchScenario({
      repo: { gates: [{ id: "work", command: "test -f task.txt" }] },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script((req) =>
          fakeTurnResult(req, { text: "read the task and planned" }),
        );
        harness.script((req, ctx) => {
          finishAsk = promptWithFolder(req);
          return implementerTurn("task.txt")(req, ctx);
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
      assert: (scope) => expectUnfinishedFlow(scope, finishAsk),
    });
  });
}

describe("unfinished implement turn in the shipped flow", () => {
  landsEditsInShippedFlow();
});
