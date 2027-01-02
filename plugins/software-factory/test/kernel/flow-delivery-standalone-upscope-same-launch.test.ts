import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { createFolderStore } from "../../src/kernel/store.js";
import {
  cleanup as cleanupGoal,
  expectLaunch,
  makeGoal,
  simpleTask,
  stateOf,
  writeTask as writeGoalTask,
  writePlan,
} from "./e2e-helpers.js";
import { scriptPmNote } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

function readClass(goalDir: string): unknown {
  return yaml.parse(fs.readFileSync(path.join(goalDir, "class.yaml"), "utf8"));
}

describe("standalone implementer upscope", () => {
  it("keeps the standalone class and reviewer upscope ask when only the implementer raises upscope", async () => {
    const goal = makeGoal({ classYaml: "class: task\nslug: solo\n" });
    try {
      writeGoalTask(goal.goalDir, simpleTask("solo", "solo.txt"));
      const harness = new FakeHarness({ id: "fake" });
      let classAfterImplement: unknown;
      let reviewPrompt = "";
      scriptOutcome(
        harness,
        "implement",
        outcome({
          ending: {
            ending: "integrate",
            upscope: "needs an architect: two services, not one",
          },
          summary: "needs an architect: two services, not one",
          changeSummary: "add solo.txt",
        }),
        { name: "solo.txt", content: "v1\n" },
      );
      harness.script(
        (req, ctx) => {
          classAfterImplement = readClass(goal.goalDir);
          reviewPrompt = req.prompt;
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              verdict: "approve",
              changeSummary: "add solo.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: (req) => fakeTurnIdentity(req).step === "review" },
      );
      await expectLaunch(0, goal.repo, harness, 1);
      const records = await createFolderStore(
        goal.goalDir,
        undefined,
        {},
        undefined,
        goal.recordsDir,
      ).listRecords();
      expect(classAfterImplement).toEqual({ class: "task", slug: "solo" });
      expect(reviewPrompt).toContain("ending.upscope");
      expect(records.some((r) => r.step === "architect")).toBe(false);
      expect(records.filter((r) => r.step === "front-stop")).toEqual([
        expect.objectContaining({ ok: true }),
      ]);
      expect(
        records.filter(
          (r) => r.step === "upscope-concern" && r.slug === "solo",
        ),
      ).toEqual([]);
      expect(readClass(goal.goalDir)).toEqual({ class: "task", slug: "solo" });
      expect((await stateOf(goal.goalDir)).tasks.solo!.status).toBe("merged");
    } finally {
      cleanupGoal(goal);
    }
  });
});

describe("standalone same-launch upscope", () => {
  it.skipIf(process.platform === "win32")(
    "reaches the architect in the same launch with the kept branch and concerns in the pack",
    async () => {
      const goal = makeGoal({ classYaml: "class: task\nslug: solo\n" });
      try {
        writeGoalTask(goal.goalDir, simpleTask("solo", "solo.txt"));
        const harness = new FakeHarness({ id: "fake" });
        let implementerWorktree = "";
        const concernText =
          "one service cannot carry both seams; split the boundary";
        harness.script((req, ctx) => {
          implementerWorktree = req.cwd!;
          fs.writeFileSync(path.join(req.cwd!, "solo.txt"), "v1\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "implemented the first seam",
              changeSummary: "add solo.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        scriptOutcome(
          harness,
          "review",
          outcome({
            ending: {
              ending: "integrate",
              upscope: "needs an architect: two services, not one",
            },
            summary: "needs an architect: two services, not one",
            verdict: "approve",
            changeSummary: "add solo.txt",
            concerns: [
              { kind: "risk", text: concernText, evidence: "solo.txt" },
            ],
          }),
        );
        scriptPmNote(harness);
        let architectPrompt = "";
        harness.script((req, ctx) => {
          architectPrompt = req.prompt;
          writePlan(goal.goalDir, "# Plan\n\nSplit the boundary.\n");
          ctx.writeOutcome(
            outcome({ summary: "planned the split", decision: "done" }),
          );
          return fakeTurnResult(req);
        });
        await expectLaunch(0, goal.repo, harness);
        expect(architectPrompt).toContain("iterations/1/context-pack.md");
        const records = await createFolderStore(
          goal.goalDir,
          undefined,
          {},
          undefined,
          goal.recordsDir,
        ).listRecords();
        expect(records.find((r) => r.step === "architect")?.iteration).toBe(1);
        expect(records.filter((r) => r.step === "front-stop")).toEqual([]);
        expect(readClass(goal.goalDir)).toEqual({ class: "bigger" });
        expect((await stateOf(goal.goalDir)).tasks.solo!.status).toBe("merged");
        expect(
          records.filter((r) => r.step === "park" && r.slug === "solo"),
        ).toEqual([]);
        expect(
          records.filter(
            (r) => r.step === "upscope-concern" && r.slug === "solo",
          ),
        ).toHaveLength(1);
        const branchTip = goal.repo
          .git(["rev-parse", "--verify", "factory-task/demo/solo"])
          .stdout.trim();
        expect(branchTip.length).toBeGreaterThan(0);
        const pack = fs.readFileSync(
          path.join(goal.goalDir, "iterations/1/context-pack.md"),
          "utf8",
        );
        expect(pack).toContain("## Escalated task (upscope)");
        expect(pack).toContain(
          "decide upscope for task solo: needs an architect: two services, not one",
        );
        expect(pack).toContain("branch factory-task/demo/solo at ");
        expect(pack).toContain(concernText);
        const contextData = JSON.parse(
          fs.readFileSync(
            path.join(goal.goalDir, "iterations/1/context-data.json"),
            "utf8",
          ),
        );
        expect(contextData.escalation).toMatchObject({
          slug: "solo",
          class: "bigger",
          branch: "factory-task/demo/solo",
          worktree: implementerWorktree,
          head: branchTip,
          summary: "needs an architect: two services, not one",
          concerns: [{ kind: "risk", text: concernText, evidence: "solo.txt" }],
        });
      } finally {
        cleanupGoal(goal);
      }
    },
  );
});

function scriptOutcome(
  harness: FakeHarness,
  step: string,
  payload: ReturnType<typeof outcome>,
  writeFile?: { name: string; content: string },
): void {
  harness.script(
    (req, ctx) => {
      if (writeFile) {
        fs.writeFileSync(
          path.join(req.cwd!, writeFile.name),
          writeFile.content,
          "utf8",
        );
      }
      ctx.writeOutcome(payload);
      return fakeTurnResult(req);
    },
    { when: (req) => fakeTurnIdentity(req).step === step },
  );
}

async function runEscalatedStopGoal(
  implOutcome: ReturnType<typeof outcome>,
  options: {
    confirm?: boolean;
    writeFile?: { name: string; content: string };
    plan?: string;
  } = {},
) {
  const goal = makeGoal({ classYaml: "class: task\nslug: solo\n" });
  try {
    writeGoalTask(goal.goalDir, simpleTask("solo", "solo.txt"));
    const harness = new FakeHarness({ id: "fake" });
    scriptOutcome(harness, "implement", implOutcome, options.writeFile);
    if (options.confirm) {
      scriptOutcome(
        harness,
        "review",
        outcome({
          ending: { ending: "integrate" },
          verdict: "approve",
          changeSummary: "confirmed",
          summary: "confirmed",
        }),
      );
    }
    scriptPmNote(harness);
    harness.script(
      (req, ctx) => {
        writePlan(goal.goalDir, options.plan ?? "# Plan\n\nFollow up.\n");
        ctx.writeOutcome(outcome({ summary: "planned", decision: "done" }));
        return fakeTurnResult(req);
      },
      { when: (req) => fakeTurnIdentity(req).step === "architect" },
    );
    await expectLaunch(0, goal.repo, harness);
    const store = createFolderStore(
      goal.goalDir,
      undefined,
      {},
      undefined,
      goal.recordsDir,
    );
    const records = await store.listRecords();
    const pack = fs.readFileSync(
      path.join(goal.goalDir, "iterations/1/context-pack.md"),
      "utf8",
    );
    const contextData = JSON.parse(
      fs.readFileSync(
        path.join(goal.goalDir, "iterations/1/context-data.json"),
        "utf8",
      ),
    );
    const branchTip = goal.repo
      .git(["rev-parse", "--verify", "factory-task/demo/solo"])
      .stdout.trim();
    return {
      records,
      pack,
      contextData,
      branchTip,
      cls: readClass(goal.goalDir),
    };
  } finally {
    cleanupGoal(goal);
  }
}

function registerStandaloneStopTests(): void {
  it.skipIf(process.platform === "win32")(
    "escalates a standalone blocked stop confirmed by the reviewer with concern and kept branch",
    async () => {
      const res = await runEscalatedStopGoal(
        outcome({
          ending: {
            ending: "no-commit",
            why: "blocked",
            note: "needs API credentials",
          },
          summary: "needs API credentials",
        }),
        { confirm: true, plan: "# Plan\n\nProvision credentials first.\n" },
      );
      expect(res.records.find((r) => r.step === "architect")?.iteration).toBe(
        1,
      );
      expect(res.records.filter((r) => r.step === "front-stop")).toEqual([]);
      expect(res.cls).toEqual({ class: "bigger" });
      expect(res.pack).toContain("## Escalated task (upscope)");
      expect(res.pack).toContain("needs API credentials");
      expect(res.contextData.escalation).toMatchObject({
        slug: "solo",
        class: "bigger",
        branch: "factory-task/demo/solo",
        summary: "blocked: needs API credentials",
      });
      expect(res.contextData.escalation.concerns).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "plan",
            text: "solo blocked: needs API credentials",
          }),
        ]),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "escalates a standalone moot stop with its concern and branch",
    async () => {
      const res = await runEscalatedStopGoal(
        outcome({
          ending: {
            ending: "no-commit",
            why: "moot",
            note: "feature flag was removed",
          },
          summary: "feature flag was removed",
        }),
        { plan: "# Plan\n\nRe-scope without the flag.\n" },
      );
      expect(res.records.find((r) => r.step === "architect")?.iteration).toBe(
        1,
      );
      expect(res.records.filter((r) => r.step === "front-stop")).toEqual([]);
      expect(res.cls).toEqual({ class: "bigger" });
      expect(res.contextData.escalation).toMatchObject({
        slug: "solo",
        class: "bigger",
        branch: "factory-task/demo/solo",
        summary: "moot: feature flag was removed",
      });
      expect(res.contextData.escalation.concerns).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "plan",
            text: "solo moot: feature flag was removed",
          }),
        ]),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "escalates a standalone do-not-integrate stop with kept commit head and risk concern",
    async () => {
      const res = await runEscalatedStopGoal(
        outcome({
          ending: {
            ending: "do-not-integrate",
            wrong: "breaks caller contract",
            wouldHelp: "add migration first",
          },
          summary: "breaks caller contract",
        }),
        {
          confirm: true,
          writeFile: { name: "solo.txt", content: "wip\n" },
          plan: "# Plan\n\nSchedule migration first.\n",
        },
      );
      expect(res.records.find((r) => r.step === "architect")?.iteration).toBe(
        1,
      );
      expect(res.records.filter((r) => r.step === "front-stop")).toEqual([]);
      expect(res.cls).toEqual({ class: "bigger" });
      expect(res.contextData.escalation).toMatchObject({
        slug: "solo",
        class: "bigger",
        branch: "factory-task/demo/solo",
        head: res.branchTip,
        summary:
          "do-not-integrate: breaks caller contract; would help: add migration first",
      });
      expect(res.contextData.escalation.concerns).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "risk",
            text: "solo do not integrate: breaks caller contract; would help: add migration first",
          }),
        ]),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not escalate a standalone blocked stop overturned by the reviewer",
    async () => {
      const goal = makeGoal({ classYaml: "class: task\nslug: solo\n" });
      try {
        writeGoalTask(goal.goalDir, simpleTask("solo", "solo.txt"));
        const harness = new FakeHarness({ id: "fake" });
        scriptOutcome(
          harness,
          "implement",
          outcome({
            ending: {
              ending: "no-commit",
              why: "blocked",
              note: "thought dependency was missing",
            },
            summary: "thought dependency was missing",
          }),
        );
        scriptOutcome(
          harness,
          "implement",
          outcome({
            ending: { ending: "integrate" },
            summary: "implemented",
            changeSummary: "add solo.txt",
          }),
          { name: "solo.txt", content: "v1\n" },
        );
        scriptOutcome(
          harness,
          "qa",
          outcome({
            ending: { ending: "integrate" },
            qa: { verdict: "accept", findings: [], checks: [] },
            summary: "qa accepted",
          }),
        );
        scriptOutcome(
          harness,
          "review",
          outcome({
            ending: { ending: "integrate" },
            verdict: "changes",
            changeSummary: "dependency is already present",
            summary: "dependency is already present",
          }),
        );
        scriptOutcome(
          harness,
          "review",
          outcome({
            ending: { ending: "integrate" },
            verdict: "approve",
            changeSummary: "add solo.txt",
          }),
        );
        await expectLaunch(0, goal.repo, harness, 1);
        const store = createFolderStore(
          goal.goalDir,
          undefined,
          {},
          undefined,
          goal.recordsDir,
        );
        const records = await store.listRecords();
        expect(records.some((r) => r.step === "architect")).toBe(false);
        expect(records.filter((r) => r.step === "task-ending-concern")).toEqual(
          [],
        );
        expect(records.filter((r) => r.step === "front-stop")).toEqual([
          expect.objectContaining({ ok: true }),
        ]);
        expect(readClass(goal.goalDir)).toEqual({
          class: "task",
          slug: "solo",
        });
        expect((await stateOf(goal.goalDir)).tasks.solo?.status).toBe("merged");
      } finally {
        cleanupGoal(goal);
      }
    },
  );
}

describe("standalone stop escalation", () => {
  registerStandaloneStopTests();
});
