import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { expectDispatch } from "./e2e-helpers.js";
import { cause, causeText } from "./helpers.js";
import { goalStore } from "./resume-helpers.js";
import {
  checkerTurn,
  interruptedAfterAlpha,
  queueTask,
} from "./resume-repair-helpers.js";
import { scriptStallLeave, whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

async function endsStillStuckResumedIterationAtPart1(goalDir: string) {
  await goalStore(goalDir).appendRecord(
    {
      iteration: 1,
      slug: "beta",
      step: "merge",
      round: 1,
      actor: "script",
    },
    {
      ok: false,
      cause: cause(
        'merge failed: branch "factory-task/demo/beta" does not exist',
      ),
    },
  );

  const second = new FakeHarness({ id: "fake" });
  second.script(checkerTurn("architect"), {
    when: whenTurn({ step: "plancheck" }),
  });
  queueTask(second, "delta", "delta.txt");
  second.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "task branch does not exist; park it",
          verdict: "reject",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "stopped-task-settler" }) },
  );
  // The architect-summoning resume does not consume the pass budget: the
  // boundary runs at iteration 2 in the same launch.
  second.script(
    (req, ctx) => {
      fs.appendFileSync(
        path.join(goalDir, "plan.md"),
        "\n## architect edit after the stuck resume\n",
        "utf8",
      );
      ctx.writeOutcome(
        outcome({ summary: "still stuck", decision: "continue" }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );

  return { second };
}

async function endsStillStuckResumedIterationAtPart2(
  goalDir: string,
  repo: TmpRepo,
  scope: Awaited<ReturnType<typeof endsStillStuckResumedIterationAtPart1>>,
) {
  const { second } = scope;
  second.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "nothing to file" }));
      return fakeTurnResult(req);
    },
    {
      when: (req) =>
        whenTurn({ step: "pm" })(req) &&
        fakeTurnIdentity(req).record.includes("-i2-pm-"),
    },
  );
  scriptStallLeave(second, ["beta"]);
  second.script(checkerTurn("architect"), {
    when: whenTurn({ step: "plancheck" }),
  });

  await expectDispatch(
    3,
    ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "1"],
    { harnesses: { fake: second } },
  );

  const store = goalStore(goalDir);
  const records = await store.listRecords();
  const state = derive(await store.listTasks(), records);
  expect(state.tasks.beta!.status).toBe("parked");
  expect(causeText(state.tasks.beta!.cause)).toContain("does not exist");
  expect(state.tasks.gamma!.status).toBe("pending");
  expect(state.tasks.delta!.status).toBe("merged");
  // The resume is script-only: iteration 1 keeps the first launch's one
  // architect, and the stuck state reaches the boundary at iteration 2.
  expect(
    records.filter(
      (r) => r.actor === "agent" && r.step === "architect" && r.iteration === 1,
    ).length,
  ).toBe(1);
  expect(
    records.filter(
      (r) => r.actor === "agent" && r.step === "architect" && r.iteration === 2,
    ).length,
  ).toBe(1);

  return { ...scope, store, records };
}

async function endsStillStuckResumedIterationAtPart3(
  goalDir: string,
  scope: Awaited<ReturnType<typeof endsStillStuckResumedIterationAtPart2>>,
) {
  const { records, store } = scope;
  expect(
    records.filter(
      (r) => r.actor === "agent" && r.step === "plancheck" && r.iteration === 1,
    ),
  ).toHaveLength(1);
  // A script-only resume writes no digest steers.
  expect(records.filter((r) => r.step === "steer-routes")).toHaveLength(0);
  // The iteration ends at the boundary with the stuck state recorded; the
  // next iteration's architect reads the cause.
  expect(await store.readFile("iterations/1/summary.md")).toContain(
    "nothing dispatchable, non-terminal work remains: gamma pending",
  );
  expect(
    fs
      .readdirSync(path.join(goalDir, "mailbox/inbox"))
      .some((name) => name.startsWith("digest-1-")),
  ).toBe(false);
}

describe("resume repair — nothing dispatchable", () => {
  it("ends a still-stuck resumed iteration at the boundary with the cause recorded", async () => {
    const { repo, goalDir } = await interruptedAfterAlpha();
    try {
      const scope1 = await endsStillStuckResumedIterationAtPart1(goalDir);
      const scope2 = await endsStillStuckResumedIterationAtPart2(
        goalDir,
        repo,
        scope1,
      );
      await endsStillStuckResumedIterationAtPart3(goalDir, scope2);
    } finally {
      repo.cleanup();
    }
  });

  it("writes no stuck cause when a resumed iteration ends with no non-terminal task", async () => {
    const { repo, goalDir } = await interruptedAfterAlpha();
    try {
      const second = new FakeHarness({ id: "fake" });
      second.script(checkerTurn("architect"), {
        when: whenTurn({ step: "plancheck" }),
      });
      queueTask(second, "beta", "beta.txt");
      queueTask(second, "gamma", "gamma.txt");
      queueTask(second, "delta", "delta.txt");
      second.script(
        (req, ctx) => {
          fs.appendFileSync(
            path.join(goalDir, "plan.md"),
            "\n## architect edit after the resumed launch\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({ summary: "still stuck", decision: "continue" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }) },
      );
      second.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "nothing to file" }));
          return fakeTurnResult(req);
        },
        {
          when: (req) =>
            whenTurn({ step: "pm" })(req) &&
            fakeTurnIdentity(req).record.includes("-i2-pm-"),
        },
      );

      await expectDispatch(
        3,
        ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "1"],
        { harnesses: { fake: second } },
      );

      const store = goalStore(goalDir);
      const records = await store.listRecords();
      const state = derive(await store.listTasks(), records);
      expect(state.tasks.beta!.status).toBe("merged");
      expect(state.tasks.gamma!.status).toBe("merged");
      expect(state.tasks.delta!.status).toBe("merged");
      expect(await store.readFile("iterations/1/summary.md")).not.toContain(
        "nothing dispatchable",
      );
    } finally {
      repo.cleanup();
    }
  });
});
