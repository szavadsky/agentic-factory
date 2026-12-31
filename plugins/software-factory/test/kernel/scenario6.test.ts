import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { createFolderStore } from "../../src/kernel/store.js";
import {
  cleanup,
  type E2EGoal,
  expectLaunch,
  makeGoal,
} from "./e2e-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { workCalls } from "./fake-defaults.js";

describe("KERNEL0 scenario 6 — steer reaches the architect and is answered", () => {
  steerAnsweredTest();
  steerUnansweredTest();
});

function steerAnsweredTest(): void {
  it("puts the steer in the architect prompt and context pack", async () => {
    const goal = makeGoal();
    try {
      goal.repo.writeFile(
        ".factory/prompts/top/initial/architect.md",
        "{{ steers_index }}\n",
      );
      const harness = await launchAnsweredSteer(goal);
      expectSteerVisibleToArchitect(goal, harness);
    } finally {
      cleanup(goal);
    }
  });

  it("moves the steer to processed and answers it in the outbox", async () => {
    const goal = makeGoal();
    try {
      await launchAnsweredSteer(goal);
      expectSteerAnswered(goal);
    } finally {
      cleanup(goal);
    }
  });
}

async function launchAnsweredSteer(goal: E2EGoal): Promise<FakeHarness> {
  const store = createFolderStore(
    goal.goalDir,
    undefined,
    {},
    undefined,
    goal.recordsDir,
  );
  await store.ensureLayout();
  await postSteer(
    store,
    "s1",
    "Keep the public API names stable; rename only internals.",
  );

  const harness = new FakeHarness({ id: "fake" });
  // No plan before launch: no PM steer turn; the first architect turn
  // carries the steer.
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "read the steer",
        decision: "done",
        forward: ["steer s1: names stay, internals only"],
      }),
    );
    return fakeTurnResult(req);
  });

  await expectLaunch(0, goal.repo, harness);
  return harness;
}

function expectSteerVisibleToArchitect(
  goal: E2EGoal,
  harness: FakeHarness,
): void {
  const calls = workCalls(harness);
  expect(calls).toHaveLength(1);
  const inputs = promptWithFolder(calls[0]!);
  expect(inputs).toContain("mailbox/inbox/s1.md");
  expect(inputs).toContain("Keep the public API names stable");
  const pack = fs.readFileSync(
    path.join(goal.goalDir, "iterations/1/context-pack.md"),
    "utf8",
  );
  expect(pack).toContain("## Pending steers");
  expect(pack).toContain("1 pending steer: s1");
  expect(pack).toContain("(#steers)");
}

function expectSteerAnswered(goal: E2EGoal): void {
  expect(fs.readdirSync(path.join(goal.goalDir, "mailbox/inbox"))).toEqual([]);
  expect(
    fs.existsSync(path.join(goal.goalDir, "mailbox/processed/s1.md")),
  ).toBe(true);
  const response = fs.readFileSync(
    path.join(goal.goalDir, "mailbox/outbox/steer-s1.md"),
    "utf8",
  );
  expect(response).toContain("names stay, internals only");
  expect(response).toContain("Source: mailbox/inbox/s1.md");
  const summary = fs.readFileSync(
    path.join(goal.goalDir, "iterations/1/summary.md"),
    "utf8",
  );
  expect(summary).toContain("goal-met");
}

function steerUnansweredTest(): void {
  it("leaves an unanswered steer in the inbox and reports it to the owner", async () => {
    const goal = makeGoal();
    try {
      const store = createFolderStore(
        goal.goalDir,
        undefined,
        {},
        undefined,
        goal.recordsDir,
      );
      await store.ensureLayout();
      await postSteer(store, "s2", "Do not touch the billing module.");

      const harness = new FakeHarness({ id: "fake" });
      // No plan before launch: no PM steer turn; the first architect turn
      // carries the steer.
      harness.script((req, ctx) => {
        expect(promptWithFolder(req)).toContain("s2");
        ctx.writeOutcome(
          outcome({ summary: "ignored the steer", decision: "done" }),
        );
        return fakeTurnResult(req);
      });

      await expectLaunch(0, goal.repo, harness);
      expect(
        fs.existsSync(path.join(goal.goalDir, "mailbox/inbox/s2.md")),
      ).toBe(true);
      expect(
        fs.existsSync(path.join(goal.goalDir, "mailbox/outbox/steer-s2.md")),
      ).toBe(false);
      const summary = fs.readFileSync(
        path.join(goal.goalDir, "iterations/1/summary.md"),
        "utf8",
      );
      expect(summary).toContain("steer s2 is still in mailbox/inbox/s2.md");
    } finally {
      cleanup(goal);
    }
  });
}
