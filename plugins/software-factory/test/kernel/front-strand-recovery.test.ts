import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import {
  cleanup,
  expectLaunch,
  implementerTurn,
  recordsOf,
  stateOf,
  writeTask,
} from "./e2e-helpers.js";
import { workCalls } from "./fake-defaults.js";
import {
  classifyOnlyFront,
  singleTypeGoal,
  twoTypeGoal,
  typedFollowUpFront,
  typedTask,
  writeClass,
  writePack,
} from "./front-task-type-fixtures.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

describe("front stranded type recovery", () => {
  registerStrandedRecovery();

  registerStrandedBlockedResume();

  registerStrandedNoTask();

  registerStrandedTypeRepair();

  registerStrandedSingleType();
});

function registerStrandedRecovery(): void {
  it("recovers a stranded type follow-up once on the resumed front session", async () => {
    const goal = twoTypeGoal();
    try {
      const killed = new FakeHarness({ id: "fake" });
      killed.script(classifyOnlyFront(goal));
      killed.script((req) =>
        fakeTurnResult(req, { stop: { kind: "infra", cause: "crash" } }),
      );
      await expectLaunch(1, goal.repo, killed, 1);
      expect(fs.existsSync(path.join(goal.goalDir, "tasks/feat.md"))).toBe(
        false,
      );
      const before = (await recordsOf(goal)).filter((r) => r.step === "front");

      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        expect(req.session?.id).toBe(before[0]!.session?.id);
        return typedFollowUpFront(goal, "feature")(req, ctx);
      });
      harness.script(implementerTurn("feat.txt"));
      await expectLaunch(0, goal.repo, harness, 3);

      const front = (await recordsOf(goal)).filter((r) => r.step === "front");
      expect(front).toHaveLength(3);
      expect((await stateOf(goal.goalDir)).tasks.feat!.status).toBe("merged");
      expect(workCalls(harness)).toHaveLength(2);
    } finally {
      cleanup(goal);
    }
  });

  it("starts the recovered type follow-up de novo when no front session exists", async () => {
    const goal = twoTypeGoal();
    try {
      writePack(goal);
      writeClass(goal, "class: task\nslug: feat\n");
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        expect(req.session).toBeUndefined();
        expect(promptWithFolder(req)).toContain(
          "`feature` or `quick` for task",
        );
        expect(promptWithFolder(req)).toContain("feature (flow: feature");
        expect(promptWithFolder(req)).toContain("quick (flow: quick");
        expect(promptWithFolder(req)).toContain("delivery — issue when:");
        writeTask(goal.goalDir, typedTask("feat", "feat.txt", "feature"));
        ctx.writeOutcome(outcome({ summary: "typed the task" }));
        return fakeTurnResult(req);
      });
      harness.script(implementerTurn("feat.txt"));
      await expectLaunch(0, goal.repo, harness, 3);

      const front = (await recordsOf(goal)).filter((r) => r.step === "front");
      expect(front).toHaveLength(1);
      expect((await stateOf(goal.goalDir)).tasks.feat!.status).toBe("merged");
    } finally {
      cleanup(goal);
    }
  });
}

function registerStrandedBlockedResume(): void {
  it("starts the recovered type follow-up de novo when the front session cannot resume", async () => {
    const goal = twoTypeGoal();
    try {
      const killed = new FakeHarness({ id: "fake" });
      killed.script(classifyOnlyFront(goal));
      killed.script((req) =>
        fakeTurnResult(req, { stop: { kind: "infra", cause: "crash" } }),
      );
      await expectLaunch(1, goal.repo, killed, 1);
      expect(
        (await recordsOf(goal)).filter((r) => r.step === "front"),
      ).toHaveLength(2);

      const harness = new FakeHarness({ id: "fake", caps: { resume: false } });
      harness.script((req, ctx) => {
        expect(req.session).toBeUndefined();
        expect(promptWithFolder(req)).toContain(
          "`feature` or `quick` for task",
        );
        writeTask(goal.goalDir, typedTask("feat", "feat.txt", "feature"));
        ctx.writeOutcome(outcome({ summary: "typed the task" }));
        return fakeTurnResult(req);
      });
      harness.script(implementerTurn("feat.txt"));
      await expectLaunch(0, goal.repo, harness, 3);

      expect(
        (await recordsOf(goal)).filter((r) => r.step === "front"),
      ).toHaveLength(3);
      expect((await stateOf(goal.goalDir)).tasks.feat!.status).toBe("merged");
    } finally {
      cleanup(goal);
    }
  });
}

function registerStrandedNoTask(): void {
  it("ends the launch as infra when the recovered follow-up writes no task", async () => {
    const goal = twoTypeGoal();
    try {
      writePack(goal);
      writeClass(goal, "class: task\nslug: feat\n");
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        expect(promptWithFolder(req)).toContain(
          "`feature` or `quick` for task",
        );
        ctx.writeOutcome(outcome({ summary: "typed nothing" }));
        return fakeTurnResult(req);
      });
      await expectLaunch(1, goal.repo, harness, 3);

      // One recovered turn, no retry inside the launch and no implement.
      expect(workCalls(harness)).toHaveLength(1);
      const records = await recordsOf(goal);
      expect(records.filter((r) => r.step === "front")).toHaveLength(1);
      expect(records.filter((r) => r.step === "implement")).toEqual([]);
      const summary = fs.readFileSync(
        path.join(goal.goalDir, "iterations/1/summary.md"),
        "utf8",
      );
      expect(summary).toContain("needs exactly one task file");
    } finally {
      cleanup(goal);
    }
  });
}

function registerStrandedTypeRepair(): void {
  it("repairs an unconfigured type written by the recovered follow-up", async () => {
    const goal = twoTypeGoal();
    try {
      writePack(goal);
      writeClass(goal, "class: task\nslug: feat\n");
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        expect(req.session).toBeUndefined();
        writeTask(goal.goalDir, typedTask("feat", "feat.txt", "ghost"));
        ctx.writeOutcome(outcome({ summary: "typed the task" }));
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        expect(promptWithFolder(req)).toContain(
          'type "ghost" is not configured',
        );
        writeTask(goal.goalDir, typedTask("feat", "feat.txt", "feature"));
        ctx.writeOutcome(outcome({ summary: "typed the task" }));
        return fakeTurnResult(req);
      });
      harness.script(implementerTurn("feat.txt"));
      await expectLaunch(0, goal.repo, harness, 3);

      const front = (await recordsOf(goal)).filter((r) => r.step === "front");
      expect(front).toHaveLength(1);
      expect(front[0]!.repairFindings).toEqual([
        'task "feat" has type "ghost": type "ghost" is not configured',
      ]);
      expect((await stateOf(goal.goalDir)).tasks.feat!.status).toBe("merged");
      expect(workCalls(harness)).toHaveLength(3);
    } finally {
      cleanup(goal);
    }
  });
}

function registerStrandedSingleType(): void {
  it("recovers a stranded single-type front de novo without manual class removal", async () => {
    const goal = singleTypeGoal();
    try {
      writePack(goal);
      writeClass(goal, "class: task\nslug: feat\n");
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        expect(req.session).toBeUndefined();
        expect(promptWithFolder(req)).toContain("`feature` for task");
        writeTask(goal.goalDir, typedTask("feat", "feat.txt", "feature"));
        ctx.writeOutcome(outcome({ summary: "typed the task" }));
        return fakeTurnResult(req);
      });
      harness.script(implementerTurn("feat.txt"));
      await expectLaunch(0, goal.repo, harness, 3);

      const front = (await recordsOf(goal)).filter((r) => r.step === "front");
      expect(front).toHaveLength(1);
      expect((await stateOf(goal.goalDir)).tasks.feat!.status).toBe("merged");
      expect(workCalls(harness)).toHaveLength(2);
    } finally {
      cleanup(goal);
    }
  });

  it("recovers a stranded single-type front on the resumed front session", async () => {
    const goal = singleTypeGoal();
    try {
      const killed = new FakeHarness({ id: "fake" });
      killed.script(classifyOnlyFront(goal));
      await expectLaunch(1, goal.repo, killed, 1);
      expect(fs.existsSync(path.join(goal.goalDir, "tasks/feat.md"))).toBe(
        false,
      );
      const before = (await recordsOf(goal)).filter((r) => r.step === "front");

      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        expect(req.session?.id).toBe(before[0]!.session?.id);
        expect(promptWithFolder(req)).toContain("`feature` for task");
        writeTask(goal.goalDir, typedTask("feat", "feat.txt", "feature"));
        ctx.writeOutcome(outcome({ summary: "typed the task" }));
        return fakeTurnResult(req);
      });
      harness.script(implementerTurn("feat.txt"));
      await expectLaunch(0, goal.repo, harness, 3);

      const front = (await recordsOf(goal)).filter((r) => r.step === "front");
      expect(front).toHaveLength(2);
      expect((await stateOf(goal.goalDir)).tasks.feat!.status).toBe("merged");
      expect(workCalls(harness)).toHaveLength(2);
    } finally {
      cleanup(goal);
    }
  });
}
