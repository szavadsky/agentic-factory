import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { formatCause } from "../../src/kernel/cause.js";
import { derive } from "../../src/kernel/derive.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { expectDispatch } from "./e2e-helpers.js";
import { causeText } from "./helpers.js";
import {
  drainedAfterAlpha,
  goalStore,
  silenceWarn,
  turnsBeforeFirstTask,
} from "./resume-helpers.js";
import { outcome } from "./test-env.js";

const RUN = (iterations: string) => [
  "run",
  "--repo",
  "",
  "--goal",
  "demo",
  "--iterations",
  iterations,
];

function args(repoDir: string, iterations: string): string[] {
  const out = RUN(iterations);
  out[2] = repoDir;
  return out;
}

function stillGoing(harness: FakeHarness, turns: number): FakeHarness {
  for (let i = 0; i < turns; i++) {
    harness.script((req, ctx) => {
      ctx.writeOutcome(
        outcome({ summary: "still going", decision: "continue" }),
      );
      return fakeTurnResult(req);
    });
  }
  return harness;
}

describe("resume gate — recorded, bounded attempts", () => {
  it("delta state: refuses the resume with a cause, runs the boundary in-launch, never re-resumes", async () => {
    const { repo, goalDir } = await drainedAfterAlpha();
    const restoreWarn = silenceWarn();
    try {
      const scope1 = await deltaStateRefusesResumeCauseRunsPart1(goalDir, repo);
      await deltaStateRefusesResumeCauseRunsPart2(repo, scope1);
    } finally {
      restoreWarn();
      repo.cleanup();
    }
  }, 120_000);

  it("a healthy resume records its attempt and, when its plan-check summons the architect, does not consume the pass budget", async () => {
    const { repo, goalDir } = await drainedAfterAlpha();
    const restoreWarn = silenceWarn();
    try {
      const scope1 = await aHealthyResumeRecordsAttemptWhenPart1(repo, goalDir);
      await aHealthyResumeRecordsAttemptWhenPart2(scope1);
    } finally {
      restoreWarn();
      repo.cleanup();
    }
  }, 120_000);
});

async function aHealthyResumeRecordsAttemptWhenPart1(
  repo: Awaited<ReturnType<typeof drainedAfterAlpha>>["repo"],
  goalDir: string,
) {
  const second = new FakeHarness({ id: "fake" });
  second.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
    ctx.writeOutcome(
      outcome({ summary: "beta added", changeSummary: "add beta.txt" }),
    );
    return fakeTurnResult(req);
  });
  second.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "beta approved",
        verdict: "approve",
        changeSummary: "add beta.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  second.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "needs the architect",
        planCheck: {
          verdict: "architect",
          evidence: [],
          followUps: [],
          concerns: [],
        },
      }),
    );
    return fakeTurnResult(req);
  });
  second.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
    return fakeTurnResult(req);
  });
  // One pass of budget: the resume does not count, so the boundary runs.
  await expectDispatch(0, args(repo.dir, "1"), {
    harnesses: { fake: second },
  });

  const store = goalStore(goalDir);
  const records = await store.listRecords();
  const resumes = records.filter((r) => r.step === "resume");
  expect(resumes).toHaveLength(1);
  expect(resumes[0]!.iteration).toBe(1);
  expect(resumes[0]!.outcome?.summary).toBe("resume attempt 1 of iteration 1");
  expect(records.some((r) => r.step === "resume-refused")).toBe(false);
  // Script-only: beta's task turn is the first agent turn, with no digest.
  expect(turnsBeforeFirstTask(second)).toEqual([]);
  expect(
    records.filter(
      (r) => r.actor === "agent" && r.step === "digest" && r.iteration === 1,
    ),
  ).toHaveLength(0);

  return { store, records, second };
}

async function aHealthyResumeRecordsAttemptWhenPart2(
  scope: Awaited<ReturnType<typeof aHealthyResumeRecordsAttemptWhenPart1>>,
) {
  const { records, store, second } = scope;
  expect(
    records.filter((r) => r.slug === "beta").every((r) => r.iteration === 1),
  ).toBe(true);
  expect(turnsBeforeFirstTask(second)).toEqual([]);
  expect(
    records.filter(
      (r) => r.actor === "agent" && r.step === "architect" && r.iteration === 2,
    ),
  ).toHaveLength(1);
  expect(derive(await store.listTasks(), records).goal).toBe("done");
}

async function deltaStateRefusesResumeCauseRunsPart1(
  goalDir: string,
  repo: Awaited<ReturnType<typeof drainedAfterAlpha>>["repo"],
) {
  const store = goalStore(goalDir);
  // Delta's stuck state: iteration 1 interrupted with beta ready, beta
  // held by a pending steer, and the iteration's latest plan-check is
  // architect.
  await postSteer(store, "s1", "Hold beta until the architect looks.");
  fs.mkdirSync(path.join(goalDir, "mailbox/holds"), { recursive: true });
  fs.writeFileSync(
    path.join(goalDir, "mailbox/holds/s1.yaml"),
    "slugs: [beta]\ngoal: false\n",
    "utf8",
  );
  await store.appendRecord(
    { iteration: 1, step: "plancheck", round: 1, actor: "agent" },
    {
      ok: true,
      outcome: {
        status: "done",
        summary: "plan needs the architect",
        concerns: [],
        forward: [],
        planCheck: {
          verdict: "architect",
          evidence: [],
          followUps: [],
          concerns: [],
        },
      },
    },
  );
  const before = derive(await store.listTasks(), await store.listRecords());
  expect(before.interrupted).toBe(true);
  expect(before.iteration).toBe(1);
  expect(before.tasks.beta!.status).toBe("ready");

  const second = new FakeHarness({ id: "fake" });
  stillGoing(second, 4);
  await expectDispatch(3, args(repo.dir, "1"), {
    harnesses: { fake: second },
  });

  const records = await store.listRecords();
  const refused = records.filter((r) => r.step === "resume-refused");
  expect(refused).toHaveLength(1);
  expect(refused[0]!.iteration).toBe(1);
  expect(causeText(refused[0]!.cause)).toContain("architect");
  expect(records.some((r) => r.step === "resume")).toBe(false);

  return { store, records };
}

async function deltaStateRefusesResumeCauseRunsPart2(
  repo: Awaited<ReturnType<typeof drainedAfterAlpha>>["repo"],
  scope: Awaited<ReturnType<typeof deltaStateRefusesResumeCauseRunsPart1>>,
) {
  const { records, store } = scope;
  expect(
    records.filter(
      (r) => r.actor === "agent" && r.step === "architect" && r.iteration === 2,
    ),
  ).toHaveLength(1);
  expect(
    records.filter((r) => r.iteration === 1 && r.slug === "beta"),
  ).toHaveLength(0);

  // A second launch stands on iteration 2: iteration 1 is never resumed.
  const third = new FakeHarness({ id: "fake" });
  stillGoing(third, 4);
  await expectDispatch(3, args(repo.dir, "1"), {
    harnesses: { fake: third },
  });
  const after = await store.listRecords();
  expect(
    after.filter((r) => r.step === "resume" && r.iteration === 1),
  ).toHaveLength(0);
  expect(
    after.filter((r) => r.step === "resume-refused" && r.iteration === 1),
  ).toHaveLength(1);
}
