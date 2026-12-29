import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { createDrainController } from "../../src/kernel/signals.js";
import { expectDispatch } from "./e2e-helpers.js";
import {
  ALPHA,
  BETA,
  PLAN,
  goalStore,
  setupRepo,
  silenceWarn,
  turnsBeforeFirstTask,
} from "./resume-helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

describe("resume iteration — an unclaimed steer", () => {
  it("gives an unclaimed steer its PM steer turn after resume", async () => {
    await givesUnclaimedSteerPMSteerTurn();
  });
});

/** Runs the unclaimed-steer resume scenario end to end. */
async function givesUnclaimedSteerPMSteerTurn(): Promise<void> {
  const { repo, goalDir, taskDir } = setupRepo();
  const controller = createDrainController();
  const restoreWarn = silenceWarn();
  try {
    const scope1 = await givesUnclaimedSteerPMSteerTurnPart1(
      goalDir,
      taskDir,
      controller,
      repo,
    );
    const scope2 = await givesUnclaimedSteerPMSteerTurnPart2(
      goalDir,
      repo,
      scope1,
    );
    await givesUnclaimedSteerPMSteerTurnPart3(goalDir, scope2);
  } finally {
    restoreWarn();
    repo.cleanup();
  }
}

async function givesUnclaimedSteerPMSteerTurnPart1(
  goalDir: string,
  taskDir: string,
  controller: ReturnType<typeof createDrainController>,
  repo: ReturnType<typeof setupRepo>["repo"],
) {
  const first = new FakeHarness({ id: "fake" });
  first.script((req, ctx) => {
    fs.writeFileSync(path.join(goalDir, "plan.md"), PLAN, "utf8");
    ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
    return fakeTurnResult(req);
  });
  first.script((req, ctx) => {
    fs.writeFileSync(path.join(taskDir, "alpha.md"), ALPHA, "utf8");
    fs.writeFileSync(path.join(taskDir, "beta.md"), BETA, "utf8");
    ctx.writeOutcome(outcome({ summary: "filed" }));
    return fakeTurnResult(req);
  });
  first.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n", "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "alpha added",
        changeSummary: "add alpha.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  first.script((req, ctx) => {
    controller.handleSignal("SIGINT");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "alpha approved",
        verdict: "approve",
        changeSummary: "add alpha.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  await expectDispatch(130, ["run", "--repo", repo.dir, "--goal", "demo"], {
    harnesses: { fake: first },
    signals: controller,
  });

  // Dropped after the dying pass boundary read it: never claimed by the
  // architect, never given a PM steer turn in the dying pass.
  const inbox = goalStore(goalDir);
  await postSteer(inbox, "s1", "Please note beta for later.");
  const pmBefore = (await inbox.listRecords()).filter(
    (r) => r.actor === "agent" && r.step === "pm" && r.iteration === 1,
  ).length;
  expect(pmBefore).toBe(1);

  const second = new FakeHarness({ id: "fake" });

  return { second };
}

async function givesUnclaimedSteerPMSteerTurnPart2(
  goalDir: string,
  repo: ReturnType<typeof setupRepo>["repo"],
  scope: Awaited<ReturnType<typeof givesUnclaimedSteerPMSteerTurnPart1>>,
) {
  const { second } = scope;
  second.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "steer s1 routed to the architect",
          steerRoutes: [{ steer: "s1", route: "architect" }],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => promptWithFolder(req).includes("s1") },
  );
  second.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "beta added",
        changeSummary: "add beta.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  second.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "beta approved",
        verdict: "approve",
        changeSummary: "add beta.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  // The resumed pass is not budgeted: the boundary closes the goal.
  second.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  await expectDispatch(
    0,
    ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "1"],
    { harnesses: { fake: second } },
  );

  const store2 = goalStore(goalDir);
  const records2 = await store2.listRecords();
  const state2 = derive(await store2.listTasks(), records2);
  expect(state2.tasks.beta!.status).toBe("merged");

  return { ...scope, records2 };
}

async function givesUnclaimedSteerPMSteerTurnPart3(
  goalDir: string,
  scope: Awaited<ReturnType<typeof givesUnclaimedSteerPMSteerTurnPart2>>,
) {
  const { records2, second } = scope;
  // Script-only: the pending steer's PM turn is the one agent turn before
  // dispatch, and no digest precedes it.
  expect(turnsBeforeFirstTask(second)).toEqual(["pm"]);
  expect(
    records2.filter(
      (r) => r.actor === "agent" && r.step === "digest" && r.iteration === 1,
    ).length,
  ).toBe(0);
  // One PM turn for the first launch's derive, one for the pending steer.
  expect(
    records2.filter(
      (r) => r.actor === "agent" && r.step === "pm" && r.iteration === 1,
    ).length,
  ).toBe(2);
  expect(fs.existsSync(path.join(goalDir, "mailbox/holds/s1.yaml"))).toBe(true);
}
