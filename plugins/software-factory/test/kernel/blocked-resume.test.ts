import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runGoal } from "../../src/kernel/launch.js";
import { testPriceSource } from "../helpers/price-source.js";
import {
  cleanup,
  makeGoal,
  scriptSteerRoutes,
  stateOf,
  writePlan,
} from "./e2e-helpers.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

function blockingArchitect(harness: FakeHarness): void {
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({ summary: "waiting on the operator", decision: "blocked" }),
    );
    return fakeTurnResult(req);
  });
}

function postInbox(goalDir: string, id: string, text: string): void {
  const inbox = path.join(goalDir, "mailbox/inbox");
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, `${id}.md`), `${text}\n`, "utf8");
}

describe("blocked goal resumes on an operator steer", () => {
  it("resumes an architect-blocked goal after a steer and still stops without one", async () => {
    const goal = makeGoal();
    try {
      writePlan(goal.goalDir, "# Plan\n\n## alpha\nCreate alpha.txt.\n");
      const harness = withKernelRoleFallbacks(new FakeHarness({ id: "fake" }));
      const run = () =>
        runGoal({
          repo: goal.repo.dir,
          goal: "demo",
          iterations: 3,
          harnesses: { fake: harness },
          baseGates: false,
          priceSource: testPriceSource(goal.repo.dir),
        });

      blockingArchitect(harness);
      expect((await run()).stop).toBe("blocked");

      const idle = await run();
      expect(idle.stop).toBe("blocked");
      expect(idle.iterations).toBe(0);

      postInbox(goal.goalDir, "s1", "The input arrived; close the goal.");
      scriptSteerRoutes(harness, ["s1"]);
      harness.script((req, ctx) => {
        expect(promptWithFolder(req)).toContain(
          "The input arrived; close the goal.",
        );
        ctx.writeOutcome(
          outcome({
            summary: "input accepted",
            decision: "done",
            forward: ["steer s1: input accepted"],
          }),
        );
        return fakeTurnResult(req);
      });
      const resumed = await run();
      expect(resumed.stop).toBe("done");
      expect((await stateOf(goal.goalDir)).goal).toBe("done");
    } finally {
      cleanup(goal);
    }
  }, 90_000);

  it("resumes a goal blocked with a routed steer the architect never answered", async () => {
    const goal = makeGoal();
    try {
      writePlan(goal.goalDir, "# Plan\n\n## alpha\nCreate alpha.txt.\n");
      const harness = withKernelRoleFallbacks(new FakeHarness({ id: "fake" }));
      const run = () =>
        runGoal({
          repo: goal.repo.dir,
          goal: "demo",
          iterations: 3,
          harnesses: { fake: harness },
          baseGates: false,
          priceSource: testPriceSource(goal.repo.dir),
        });

      postInbox(goal.goalDir, "s1", "Which database should we pick?");
      scriptSteerRoutes(harness, ["s1"]);
      blockingArchitect(harness);
      expect((await run()).stop).toBe("blocked");
      expect(
        fs.existsSync(path.join(goal.goalDir, "mailbox/inbox/s1.md")),
      ).toBe(true);

      harness.script((req, ctx) => {
        expect(promptWithFolder(req)).toContain(
          "Which database should we pick?",
        );
        ctx.writeOutcome(
          outcome({
            summary: "database chosen",
            decision: "done",
            forward: ["steer s1: use sqlite"],
          }),
        );
        return fakeTurnResult(req);
      });
      expect((await run()).stop).toBe("done");
      expect(
        fs.existsSync(path.join(goal.goalDir, "mailbox/inbox/s1.md")),
      ).toBe(false);
    } finally {
      cleanup(goal);
    }
  }, 90_000);
});
