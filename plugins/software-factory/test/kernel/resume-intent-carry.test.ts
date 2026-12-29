import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { expectDispatch } from "./e2e-helpers.js";
import { drainedAfterAlpha, goalStore } from "./resume-helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { scriptAuthOutages } from "./turn-outage-retry-helpers.js";
import { outcome } from "./test-env.js";

function scriptBetaMerge(second: FakeHarness) {
  second.script(
    (req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "beta added",
          changeSummary: "add beta.txt",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "beta", step: "implement" }) },
  );
  second.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "beta approved",
          verdict: "approve",
          changeSummary: "add beta.txt",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "beta", step: "review" }) },
  );
}

async function primeIntentRoute(
  store: ReturnType<typeof goalStore>,
  goalDir: string,
  delivered: boolean,
) {
  await postSteer(store, "s1", "Clarify scope: exports are out of scope.");
  await store.appendRecord(
    { iteration: 1, step: "steer-routes", round: 1, actor: "script" },
    {
      ok: true,
      outcome: outcome({
        summary: "steer routes: s1=intent",
        steerRoutes: [{ steer: "s1", route: "intent" }],
      }),
    },
  );
  if (!delivered) return;
  fs.appendFileSync(
    path.join(goalDir, "intent.md"),
    "\nExports are out of scope.\n",
    "utf8",
  );
  await store.appendRecord(
    { iteration: 1, step: "intent", round: 1, actor: "agent", slug: "s1" },
    {
      ok: true,
      outcome: outcome({ summary: "intent recorded" }),
    },
  );
}

async function maxSeq(store: ReturnType<typeof goalStore>) {
  return Math.max(
    0,
    ...(await store.listRecords()).map((record) => record.seq),
  );
}

describe("work resume replays missing intent carries", () => {
  it("a work resume replays a missing intent carry before dispatch, in the resumed iteration", async () => {
    const { repo, goalDir } = await drainedAfterAlpha();
    try {
      const store = goalStore(goalDir);
      await primeIntentRoute(store, goalDir, false);
      const beforeSeq = await maxSeq(store);

      const second = new FakeHarness({ id: "fake" });
      second.script(
        (req, ctx) => {
          fs.appendFileSync(
            path.join(goalDir, "intent.md"),
            "\nExports are out of scope.\n",
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: "intent recorded" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "intent" }) },
      );
      scriptBetaMerge(second);
      second.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "goal met after ruling",
              decision: "done",
              forward: ["steer s1: ruled at the boundary"],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }) },
      );
      await expectDispatch(
        0,
        ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "1"],
        { harnesses: { fake: second } },
      );

      const records = await store.listRecords();
      const secondLaunch = records.filter((record) => record.seq > beforeSeq);
      const firstAgent = secondLaunch
        .filter((record) => record.actor === "agent")
        .sort((a, b) => a.seq - b.seq)[0];
      expect(firstAgent?.slug).toBe("s1");
      expect(firstAgent?.step).toBe("intent");
      expect(firstAgent?.iteration).toBe(1);
      const intentRecords = secondLaunch.filter(
        (record) => record.actor === "agent" && record.step === "intent",
      );
      expect(intentRecords).toHaveLength(1);
      const betaImplement = secondLaunch.find(
        (record) =>
          record.actor === "agent" &&
          record.slug === "beta" &&
          record.step === "implement",
      );
      expect(betaImplement).toBeDefined();
      expect(intentRecords[0]!.seq).toBeLessThan(betaImplement!.seq);
      expect(
        secondLaunch.some(
          (record) => record.step === "architect" && record.iteration === 1,
        ),
      ).toBe(false);
      expect(
        secondLaunch
          .filter(
            (record) => record.actor === "agent" && record.step === "architect",
          )
          .map((record) => record.iteration),
      ).toEqual([2]);
      expect(
        fs.readFileSync(path.join(goalDir, "intent.md"), "utf8"),
      ).toContain("Exports are out of scope.");
      const state = derive(await store.listTasks(), records);
      expect(state.tasks.beta!.status).toBe("merged");
    } finally {
      repo.cleanup();
    }
  });

  it("a work resume with a delivered intent carry makes no second edit", async () => {
    const { repo, goalDir } = await drainedAfterAlpha();
    try {
      const store = goalStore(goalDir);
      await primeIntentRoute(store, goalDir, true);
      const beforeSeq = await maxSeq(store);
      const intentBefore = fs.readFileSync(
        path.join(goalDir, "intent.md"),
        "utf8",
      );
      expect(intentBefore).toContain("Exports are out of scope.");

      let intentCalls = 0;
      const second = new FakeHarness({ id: "fake" });
      second.script(
        (req, ctx) => {
          intentCalls++;
          fs.appendFileSync(
            path.join(goalDir, "intent.md"),
            "\nSECOND EDIT\n",
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: "intent recorded" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "intent" }) },
      );
      scriptBetaMerge(second);
      second.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "goal met after ruling",
              decision: "done",
              forward: ["steer s1: ruled at the boundary"],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }) },
      );
      await expectDispatch(
        0,
        ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "1"],
        { harnesses: { fake: second } },
      );

      expect(intentCalls).toBe(0);
      const records = await store.listRecords();
      expect(
        records.filter(
          (record) => record.seq > beforeSeq && record.step === "intent",
        ),
      ).toHaveLength(0);
      const intentAfter = fs.readFileSync(
        path.join(goalDir, "intent.md"),
        "utf8",
      );
      expect(intentAfter).toBe(intentBefore);
      expect(intentAfter).toContain("Exports are out of scope.");
      expect(intentAfter).not.toContain("SECOND EDIT");
      const state = derive(await store.listTasks(), records);
      expect(state.tasks.beta!.status).toBe("merged");
    } finally {
      repo.cleanup();
    }
  });

  it("a work resume whose intent carry stops on outage ends infra before dispatch", async () => {
    const { repo, goalDir } = await drainedAfterAlpha();
    const runPath = path.join(repo.dir, ".factory/run.yaml");
    fs.writeFileSync(
      runPath,
      `${fs.readFileSync(runPath, "utf8")}\nonInfra: stop\n`,
      "utf8",
    );
    repo.commit("stop mode");
    try {
      const store = goalStore(goalDir);
      await primeIntentRoute(store, goalDir, false);
      const beforeSeq = await maxSeq(store);
      const intentBefore = fs.readFileSync(
        path.join(goalDir, "intent.md"),
        "utf8",
      );

      const second = new FakeHarness({ id: "fake" });
      scriptAuthOutages(second, whenTurn({ step: "intent" }));
      scriptBetaMerge(second);
      await expectDispatch(
        1,
        ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "1"],
        { harnesses: { fake: second } },
      );

      const records = await store.listRecords();
      expect(
        records.filter(
          (record) => record.seq > beforeSeq && record.slug === "beta",
        ),
      ).toHaveLength(0);
      expect(fs.readFileSync(path.join(goalDir, "intent.md"), "utf8")).toBe(
        intentBefore,
      );
      expect(
        fs.readFileSync(path.join(goalDir, "iterations/1/summary.md"), "utf8"),
      ).toContain("status: stopped-with-debt");
      expect(
        fs.readFileSync(path.join(goalDir, "iterations/1/summary.md"), "utf8"),
      ).toContain("infrastructure stop during iteration 1");
    } finally {
      repo.cleanup();
    }
  });
});
