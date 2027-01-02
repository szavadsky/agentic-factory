import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import {
  artifactContextFile,
  definePreparedContextVars,
} from "../../src/kernel/agent/prepared-context.js";
import { promptVars } from "../../src/kernel/flow-context-vars.js";
import { taskFitText } from "../../src/kernel/task-fit.js";
import { spikeReportPath } from "../../src/kernel/spike-report-ref.js";
import type {
  FlowDefinition,
  StepRecord,
  TaskFile,
  TaskState,
  TaskStatus,
} from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";
import { rec, task, whenTurn } from "./helpers.js";
import { launchSession, promptWithFolder } from "./launch-folder-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  runTaskSteps,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

function statesOf(
  statuses: Record<string, TaskStatus>,
): Record<string, TaskState> {
  return Object.fromEntries(
    Object.entries(statuses).map(([slug, status]) => [
      slug,
      { status } as TaskState,
    ]),
  );
}

describe("task fit", () => {
  it("shows milestone, dependencies, dependents and neighbours, leaving out cancelled tasks", () => {
    const tasks: TaskFile[] = [
      task("dep-done", { title: "Done dep" }),
      task("dep-running", { title: "Running dep" }),
      task("dep-cancelled", { title: "Cancelled dep" }),
      task("earlier", { title: "Earlier milestone", milestone: "m0" }),
      task("focus", {
        title: "Focus task",
        milestone: "m1",
        deps: ["dep-done", "dep-running", "dep-cancelled", "m0"],
      }),
      task("sibling-running", { title: "Running sibling", milestone: "m1" }),
      task("sibling-waiting", { title: "Waiting sibling", milestone: "m1" }),
      task("sibling-done", { title: "Done sibling", milestone: "m1" }),
      task("sibling-deferred", { milestone: "m1", deferred: "not now" }),
      task("earlier-deferred", { milestone: "m0", deferred: "not now" }),
      task("sibling-parked", { title: "Parked sibling", milestone: "m1" }),
      task("sibling-cancelled", {
        title: "Cancelled sibling",
        milestone: "m1",
      }),
      task("child-direct", { title: "Direct child", deps: ["focus"] }),
      task("child-milestone", { title: "Milestone child", deps: ["m1"] }),
      task("child-both", { title: "Both child", deps: ["focus", "m1"] }),
      task("child-cancelled", {
        title: "Cancelled child",
        deps: ["focus"],
      }),
    ];
    const states = statesOf({
      "dep-done": "merged",
      "dep-running": "running",
      "dep-cancelled": "cancelled",
      earlier: "merged",
      focus: "running",
      "sibling-running": "running",
      "sibling-waiting": "pending",
      "sibling-done": "merged",
      "sibling-parked": "parked",
      "sibling-cancelled": "cancelled",
      "child-direct": "pending",
      "child-milestone": "pending",
      "child-both": "ready",
      "child-cancelled": "cancelled",
    });
    const text = taskFitText(tasks[4]!, tasks, states);
    expect(text).toContain("Milestone: m1");
    expect(text).toContain("- dep-done — Done dep (merged)");
    expect(text).toContain("- dep-running — Running dep (running)");
    expect(text).toContain("- m0 — milestone (merged)");
    expect(text).not.toContain("dep-cancelled");
    expect(text).not.toContain("deferred");
    expect(text).toContain("- child-direct — Direct child (pending)");
    expect(text).toContain("- child-milestone — Milestone child (pending)");
    expect(text.match(/- child-both — Both child \(ready\)/g)).toHaveLength(1);
    expect(text).not.toContain("child-cancelled");
    expect(text).toContain("- sibling-running — Running sibling (running)");
    expect(text).toContain("- sibling-waiting — Waiting sibling (pending)");
    expect(text).not.toContain("sibling-done");
    expect(text).not.toContain("sibling-parked");
    expect(text).not.toContain("sibling-cancelled");
  });

  it("caps each list at eight entries and names the remainder", () => {
    const children = Array.from({ length: 10 }, (_, index) =>
      task(`child-${String(index + 1).padStart(2, "0")}`, {
        title: `Child ${index + 1}`,
      }),
    );
    for (const child of children) child.deps = ["center"];
    const tasks = [task("center", { title: "Center" }), ...children];
    const states = statesOf({
      center: "ready",
      ...Object.fromEntries(children.map((child) => [child.slug, "pending"])),
    });
    const text = taskFitText(tasks[0]!, tasks, states);
    expect(text.match(/^- child-/gm)).toHaveLength(8);
    expect(text).toContain("- … and 2 more (10 total)");
    expect(text).not.toContain("child-09");
    expect(text).not.toContain("child-10");
  });

  it("returns no fit and an empty task_fit_path without a milestone, dependency or dependent", () => {
    const taskFile = task("solo", { title: "Solo" });
    const tasks = [taskFile];
    const states = statesOf({ solo: "ready" });
    const fit = taskFitText(taskFile, tasks, states);
    expect(fit).toBe("");

    const root = makeTmp("factory-task-fit-empty-");
    const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
    try {
      const session = launchSession(runtime);
      const vars: Record<string, unknown> = { task_fit: fit };
      definePreparedContextVars(vars, {
        folderPath: session.folderPath,
        step: "implement",
        read: (name) => vars[name],
      });
      expect(vars.task_fit_path).toBe("");
      session.render(`fit: ${String(vars.task_fit_path)}\n`, { task_fit: fit });
      expect(
        fs.existsSync(
          artifactContextFile(session.folderPath, "implement", "task_fit"),
        ),
      ).toBe(false);
    } finally {
      removeTreeSync(root);
    }
  });

  it("changes between two turns when a dependency has landed", async () => {
    const { repo, goal } = setupFlowRepo();
    const fake = new FakeHarness({ id: "fake" });
    let first = "";
    let second = "";
    fake.script(
      (req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "focus.txt"), "work\n", "utf8");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "work done",
            changeSummary: "add focus.txt",
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug: "focus", step: "implement" }) },
    );
    fake.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "accepted",
            qa: { verdict: "accept", findings: [] },
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug: "focus", step: "qa" }) },
    );
    const runtime = await makeRuntime(repo, goal, { fake });
    try {
      const dep = task("dep", {
        title: "Dependency",
        scope: ["dep.txt"],
      });
      const focus = task("focus", {
        title: "Focus",
        deps: ["dep"],
        scope: ["focus.txt"],
      });
      await writeTask(runtime, dep);
      await writeTask(runtime, focus);
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "dep",
          step: "implement",
          round: 1,
          actor: "agent",
          alias: "implementer",
        },
        {
          ok: true,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "dep started",
          }),
        },
      );
      const originalTurn = fake.calls.length;
      await runTaskSteps(runtime, focus, ["implement"]);
      first = promptWithFolder(fake.calls[originalTurn]!);
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "dep",
          step: "merge",
          round: 1,
          actor: "script",
        },
        { ok: true, commit: "dep-commit" },
      );
      const secondTurn = fake.calls.length;
      await runTaskSteps(runtime, focus, ["qa"]);
      second = promptWithFolder(fake.calls[secondTurn]!);
      expect(first).toContain("## steps/implement/context/task_fit.md");
      expect(first).toContain("- dep — Dependency (ready)");
      expect(second).toContain("## steps/qa/context/task_fit.md");
      expect(second).toContain("- dep — Dependency (merged)");
      expect(second).not.toContain("- dep — Dependency (ready)");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

const QA_FLOW: FlowDefinition = {
  steps: [
    { id: "implement", prompt: "implementer", alias: "implementer" },
    {
      id: "verify",
      prompt: "qa",
      alias: "qa",
      qa: true,
      outcomePath: "verdicts/verify.yaml",
    },
    { id: "qa", prompt: "reviewer", alias: "reviewer", review: true },
    { id: "review", prompt: "reviewer", alias: "reviewer", review: true },
    {
      id: "adjudicate",
      prompt: "adjudicator",
      alias: "reviewer",
      adjudicate: "all",
    },
  ],
};

const NO_QA_FLOW: FlowDefinition = {
  steps: [
    { id: "implement", prompt: "implementer", alias: "implementer" },
    { id: "review", prompt: "reviewer", alias: "reviewer", review: true },
  ],
};

function qaRecord(
  seq: number,
  verdict: "accept" | "changes",
  patch: Partial<StepRecord> = {},
): StepRecord {
  return rec(seq, {
    slug: "alpha",
    step: "verify",
    round: 1,
    outcome: outcome({ qa: { verdict, findings: [] } }),
    ...patch,
  });
}

describe("qa_report_path", () => {
  it("names the last accepted QA step's outcome file, found by the step's settings", () => {
    const root = makeTmp("factory-qa-report-");
    const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
    try {
      const accepted = qaRecord(1, "accept");
      const laterAccepted = qaRecord(3, "accept");
      const namedQa = qaRecord(4, "accept", { step: "qa" });
      const records = [
        accepted,
        qaRecord(2, "changes"),
        laterAccepted,
        namedQa,
      ];
      const expected = runtime.store.records.file(
        laterAccepted,
        "outcome.yaml",
      );
      expect(expected.endsWith(path.join("outcome", "verify.yaml"))).toBe(true);
      expect(expected).toContain("-verify-");
      for (const stepId of ["review", "adjudicate"]) {
        expect(
          promptVars(
            runtime,
            task("alpha"),
            "/wt/alpha",
            records,
            1,
            QA_FLOW,
            undefined,
            stepId,
          ).qa_report_path,
        ).toBe(expected);
      }
      for (const stepId of ["implement", "verify"]) {
        expect(
          promptVars(
            runtime,
            task("alpha"),
            "/wt/alpha",
            records,
            1,
            QA_FLOW,
            undefined,
            stepId,
          ).qa_report_path,
        ).toBe("");
      }
    } finally {
      removeTreeSync(root);
    }
  });

  it("is empty without a QA step and for an accepted QA turn of an earlier revision", () => {
    const root = makeTmp("factory-qa-report-empty-");
    const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
    try {
      const reviewerPath = (
        file: TaskFile,
        flow: FlowDefinition,
        records: StepRecord[],
      ) =>
        promptVars(
          runtime,
          file,
          "/wt/alpha",
          records,
          1,
          flow,
          undefined,
          "review",
        ).qa_report_path;

      expect(reviewerPath(task("alpha"), QA_FLOW, [])).toBe("");
      expect(
        reviewerPath(task("alpha"), QA_FLOW, [qaRecord(1, "changes")]),
      ).toBe("");
      expect(
        reviewerPath(task("alpha"), NO_QA_FLOW, [qaRecord(1, "accept")]),
      ).toBe("");

      const stale = qaRecord(1, "accept", { revision: 0 });
      const current = qaRecord(2, "accept", { revision: 1 });
      expect(
        reviewerPath(task("alpha", { revision: 1 }), QA_FLOW, [stale]),
      ).toBe("");
      expect(
        reviewerPath(task("alpha", { revision: 1 }), QA_FLOW, [stale, current]),
      ).toBe(runtime.store.records.file(current, "outcome.yaml"));
    } finally {
      removeTreeSync(root);
    }
  });
});

describe("task turns render", () => {
  it("renders a flow without QA", async () => {
    await runDispatchScenario({
      tasks: [
        task("docs", { type: "noqa", flow: "noqa", scope: ["task.txt"] }),
      ],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "docs\n", "utf8");
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "docs written",
                changeSummary: "add task.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "implement", slug: "docs" }) },
        );
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "docs meet the task",
                verdict: "approve",
                changeSummary: "add task.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "review", slug: "docs" }) },
        );
      },
      assert: ({ dispatch, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.docs!.status).toBe("merged");
      },
    });
  });

  it("renders a spike turn", async () => {
    await runDispatchScenario({
      tasks: [
        task("probe", { kind: "spike", flow: "spike", scope: ["finding.md"] }),
      ],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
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
          },
          { when: whenTurn({ step: "implement", slug: "probe" }) },
        );
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "finding is sound",
                verdict: "approve",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "review", slug: "probe" }) },
        );
      },
      assert: ({ dispatch, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.probe!.status).toBe("finished");
      },
    });
  });
});
