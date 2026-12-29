import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import {
  cleanup,
  type E2EGoal,
  expectLaunch,
  makeGoal,
  recordsOf,
  simpleTask,
  stateOf,
  writePlan,
  writeTask,
} from "./e2e-helpers.js";
import { workCalls } from "./fake-defaults.js";
import {
  statusLine,
  trivialFront,
  writeClass,
  writePack,
} from "./front-ladder-helpers.js";
import { causeText } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { scriptStallLeave, whenTurn } from "./s2-helpers.js";
import { delivers, outcome } from "./test-env.js";

function taskFront(goal: E2EGoal, slug: string): FakeTurnHandler {
  return (req, ctx) => {
    expect(promptWithFolder(req)).not.toContain("for task");
    writePack(goal);
    writeClass(goal, `class: task\nslug: ${slug}\n`);
    ctx.writeOutcome(outcome({ summary: "classified task" }));
    return fakeTurnResult(req);
  };
}

function typedFront(goal: E2EGoal, slug: string): FakeTurnHandler {
  return (req, ctx) => {
    expect(req.session).toBeDefined();
    expect(promptWithFolder(req)).toContain("for task");
    writeTask(
      goal.goalDir,
      simpleTask(slug, `${slug}.txt`, { body: `Create ${slug}.txt.` }),
    );
    ctx.writeOutcome(outcome({ summary: "typed the task" }));
    return fakeTurnResult(req);
  };
}

function registerFrontLadderPart3(): void {
  it("does not derive the goal status from class.yaml alone", async () => {
    const goal = makeGoal({ classYaml: "class: trivial\nslug: tiny\n" });
    try {
      writeTask(
        goal.goalDir,
        simpleTask("tiny", "tiny.txt", { flow: "just-implement" }),
      );

      expect((await stateOf(goal.goalDir)).goal).toBe("active");
      expect(await statusLine(goal)).toContain("goal demo: active");
    } finally {
      cleanup(goal);
    }
  });
}

function registerFrontLadderPart4(): void {
  it("classifies a task goal, merges one implement-review task, and never reaches architect or PM", async () => {
    const goal = makeGoal({ classYaml: null });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(taskFront(goal, "alpha"));
      harness.script(typedFront(goal, "alpha"));
      harness.script((req, ctx) => {
        const task = fs.readFileSync(
          path.join(goal.tasksDir, "alpha.md"),
          "utf8",
        );
        expect(task).toContain("flow: implement-review");
        expect(req.session).toBeUndefined();
        fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n", "utf8");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "alpha.txt created",
            changeSummary: "add alpha.txt",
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
            changeSummary: "add alpha.txt",
          }),
        );
        return fakeTurnResult(req);
      });

      await expectLaunch(0, goal.repo, harness, 3);

      const records = await recordsOf(goal);
      expect(records.filter((r) => r.step === "front")).toHaveLength(2);
      expect(records.filter((r) => r.step === "architect")).toEqual([]);
      expect(records.filter((r) => r.step === "pm")).toEqual([]);
      const implement = records.find(
        (r) => r.slug === "alpha" && r.step === "implement",
      );
      const review = records.find(
        (r) => r.slug === "alpha" && r.step === "review",
      );
      // A task-class goal keeps the implementer alias; its review stays the reviewer's.
      expect(implement?.alias).toBe("implementer");
      expect(implement?.model?.id).toBe("fake-impl");
      expect(review?.alias).toBe("reviewer");
      expect(
        records.some(
          (r) => r.slug === "alpha" && r.step === "merge" && r.ok === true,
        ),
      ).toBe(true);
      expect(workCalls(harness)).toHaveLength(5);
    } finally {
      cleanup(goal);
    }
  });
}

function registerFrontLadderPart5(): void {
  it("resumes a task-class fix turn on the implementer alias with the pack variable", async () => {
    const goal = makeGoal({ classYaml: null });
    try {
      let resumedSession: string | undefined;
      const harness = new FakeHarness({ id: "fake" });
      harness.script(taskFront(goal, "alpha"));
      harness.script(typedFront(goal, "alpha"));
      harness.script((req, ctx) => {
        expect(req.session).toBeUndefined();
        fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "v1\n", "utf8");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "alpha v1",
            changeSummary: "add alpha.txt v1",
          }),
        );
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "needs a change",
            verdict: "changes",
            changeSummary: "request v2 change",
          }),
        );
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        resumedSession = req.session?.id;
        fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "v2\n", "utf8");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "alpha v2",
            changeSummary: "update alpha.txt v2",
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
            changeSummary: "update alpha.txt v2",
          }),
        );
        return fakeTurnResult(req);
      });

      await expectLaunch(0, goal.repo, harness, 3);

      const implement = (await recordsOf(goal)).filter(
        (r) => r.slug === "alpha" && r.step === "implement",
      );
      expect(implement).toHaveLength(2);
      expect(resumedSession).toBeDefined();
      expect(implement[1]?.session?.id).toBe(implement[0]?.session?.id);
      expect(implement.map((r) => r.alias)).toEqual([
        "implementer",
        "implementer",
      ]);
    } finally {
      cleanup(goal);
    }
  });
}

function registerFrontLadderPart6(): void {
  it("runs the architect boundary with the pack the front prepared for a bigger goal", async () => {
    const goal = makeGoal({ classYaml: null });
    try {
      const packRel = contextPackRelPath(1);
      const packPath = path.join(goal.goalDir, packRel);
      const frontPack = "# FRONT PACK\n\n- the goal touches only src/\n";
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        writeClass(goal, "class: bigger\n");
        fs.mkdirSync(path.dirname(packPath), { recursive: true });
        fs.writeFileSync(packPath, frontPack, "utf8");
        ctx.writeOutcome(outcome({ summary: "classified bigger" }));
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        // The bigger goal's unannotated intent gets one triage turn before
        // the architect; the pack itself is the front's.
        expect(promptWithFolder(req)).toContain("## Annotate");
        fs.writeFileSync(
          path.join(goal.goalDir, "intent.md"),
          "# Goal\n\n[[Demo]] Build the demo.\n",
          "utf8",
        );
        ctx.writeOutcome(outcome({ summary: "annotated the intent" }));
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        expect(fs.readFileSync(packPath, "utf8")).toBe(frontPack);
        writePlan(goal.goalDir, "# Plan\n\n## alpha\nCreate alpha.\n");
        ctx.writeOutcome(
          outcome({ summary: "planned alpha", decision: "done" }),
        );
        return fakeTurnResult(req);
      });

      await expectLaunch(0, goal.repo, harness, 3);

      const records = await recordsOf(goal);
      expect(records.filter((r) => r.step === "front")).toHaveLength(1);
      const architect = records.find((r) => r.step === "architect");
      expect(architect).toBeDefined();
      expect(fs.readFileSync(packPath, "utf8")).toBe(frontPack);
      expect(architect?.iterationPackBytes).toBe(
        Buffer.byteLength(frontPack, "utf8"),
      );
      expect(records.filter((r) => r.step === "pm")).toEqual([]);
      expect(workCalls(harness)).toHaveLength(3);
    } finally {
      cleanup(goal);
    }
  });
}

function registerFrontLadderPart7(): void {
  it("skips the front turn when the goal already has a plan", async () => {
    const goal = makeGoal({ classYaml: null });
    try {
      writePlan(goal.goalDir, "# Plan\n\n## alpha\nCreate alpha.\n");
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({ summary: "plan already present", decision: "done" }),
        );
        return fakeTurnResult(req);
      });

      await expectLaunch(0, goal.repo, harness);

      const records = await recordsOf(goal);
      expect(records.filter((r) => r.step === "front")).toEqual([]);
      expect(records.filter((r) => r.step === "architect")).toHaveLength(1);
      expect(harness.calls).toHaveLength(2);
    } finally {
      cleanup(goal);
    }
  });
}

function registerFrontLadderPart8(): void {
  it("parks a trivial class without a front session instead of implementing de novo", async () => {
    const goal = makeGoal({ classYaml: null });
    try {
      writeClass(goal, "class: trivial\nslug: tiny\n");
      writeTask(
        goal.goalDir,
        simpleTask("tiny", "tiny.txt", { flow: "just-implement" }),
      );
      // No scripted turns: the front is skipped for an existing class, and the
      // implement turn must never run without a front session to resume.
      const harness = new FakeHarness({ id: "fake" });
      scriptStallLeave(harness, ["tiny"]);

      await expectLaunch(2, goal.repo, harness, 3);

      const records = await recordsOf(goal);
      expect(records.filter((r) => r.step === "front")).toEqual([]);
      expect(records.filter((r) => r.step === "architect")).toEqual([]);
      expect(
        records.filter((r) => r.slug === "tiny" && r.step === "implement"),
      ).toEqual([]);
      const parks = records.filter(
        (r) => r.slug === "tiny" && r.step === "park",
      );
      expect(parks).toHaveLength(1);
      expect(causeText(parks[0]?.cause)).toContain(
        "no front session to resume",
      );
      expect(
        records.some(
          (r) => r.slug === "tiny" && r.step === "merge" && r.ok === true,
        ),
      ).toBe(false);
      expect(workCalls(harness)).toHaveLength(1);
      expect((await stateOf(goal.goalDir)).goal).toBe("blocked");
    } finally {
      cleanup(goal);
    }
  });
}

function registerFrontLadderPart9(): void {
  it("stops a trivial goal with a recorded cause when the harness cannot resume", async () => {
    const goal = makeGoal({ classYaml: null });
    try {
      const harness = new FakeHarness({ id: "fake", caps: { resume: false } });
      harness.script(trivialFront(goal, "tiny"));
      scriptStallLeave(harness, ["tiny"]);
      // No implement script: the follow-up turn must never run de novo when
      // the probe reports no resume capability.

      await expectLaunch(2, goal.repo, harness, 3);

      const records = await recordsOf(goal);
      expect(records.filter((r) => r.step === "front")).toHaveLength(1);
      expect(
        records.filter((r) => r.slug === "tiny" && r.step === "implement"),
      ).toEqual([]);
      const parks = records.filter(
        (r) => r.slug === "tiny" && r.step === "park",
      );
      expect(parks).toHaveLength(1);
      expect(causeText(parks[0]?.cause)).toContain("cannot resume sessions");
      expect(
        records.some(
          (r) => r.slug === "tiny" && r.step === "merge" && r.ok === true,
        ),
      ).toBe(false);
      expect(workCalls(harness)).toHaveLength(2);
      expect((await stateOf(goal.goalDir)).goal).toBe("blocked");
    } finally {
      cleanup(goal);
    }
  });
}

function registerFrontLadderPart10(): void {
  it("finishes approved no-change with no incident record when a trivial turn writes only the goal checkout", async () => {
    const goal = makeGoal({ classYaml: null });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(trivialFront(goal, "tiny"));
      harness.script((req, ctx) => {
        expect(req.session).toBeDefined();
        // A relative write lands in the session cwd — the goal checkout —
        // not in the absolute worktree the prompt names.
        fs.writeFileSync(path.join(req.cwd!, "oops.txt"), "oops\n", "utf8");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "wrote to the wrong tree",
            changeSummary: "add oops.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      // The empty turn is asked again; the second one changes nothing either.
      harness.script(
        delivers({ summary: "still nothing", changeSummary: "add oops.txt" }),
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "approved",
              verdict: "approve",
              changeSummary: "add oops.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "stopped-task-settler" }) },
      );
      scriptStallLeave(harness, ["tiny"]);

      await expectLaunch(0, goal.repo, harness, 3);

      const records = await recordsOf(goal);
      const incidents = records.filter(
        (r) => r.slug === "tiny" && r.step === "containment",
      );
      expect(incidents).toHaveLength(0);
      // Approved evidenced no-change finishes without a merge per
      // agentic-disposition-fulfillment, so there is no park record.
      expect(
        records.filter((r) => r.slug === "tiny" && r.step === "park"),
      ).toEqual([]);
      expect(
        records.some(
          (r) => r.slug === "tiny" && r.step === "merge" && r.ok === true,
        ),
      ).toBe(false);
      expect((await stateOf(goal.goalDir)).goal).toBe("done");
    } finally {
      cleanup(goal);
    }
  });
}

describe("front ladder", () => {
  registerFrontLadderPart3();

  registerFrontLadderPart4();

  registerFrontLadderPart5();

  registerFrontLadderPart6();

  registerFrontLadderPart7();

  registerFrontLadderPart8();

  registerFrontLadderPart9();

  registerFrontLadderPart10();
});
