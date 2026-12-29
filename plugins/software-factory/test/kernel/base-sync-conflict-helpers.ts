import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { noBound } from "../helpers/consult-bound.js";
import {
  commitIn,
  head,
  parkAlpha,
  runImplementStep,
} from "./base-sync-helpers.js";
import { causeText, task } from "./helpers.js";
import {
  goalCheckout,
  makeRuntime,
  scriptStallLeave,
  writeTask,
} from "./s2-helpers.js";
import type { setupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

export async function parksBaseConflictWhenMarkersRemainPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  parkAlpha(harness, "clash.txt", "alpha\n");
  scriptStallLeave(harness, ["alpha"]);
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const checkout = goalCheckout(repo, goal);
  await writeTask(runtime, task("alpha", { scope: ["clash.txt"] }));
  await runDispatch(runtime, { ...noBound, iteration: 1 });
  const alphaTip = repo
    .git(["rev-parse", "factory-task/demo/alpha"])
    .stdout.trim();
  const integrationSha = commitIn(
    repo,
    checkout,
    "clash.txt",
    "integration\n",
    "factory: merge clashing task",
  );
  harness.script((req, ctx) => {
    fs.writeFileSync(
      path.join(req.cwd!, "clash.txt"),
      "<<<<<<< HEAD\nalpha\n=======\nintegration\n>>>>>>> head\n",
      "utf8",
    );
    fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "beta tried",
        changeSummary: "attempt beta.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  const beta = task("beta", { base: "alpha", scope: ["beta.txt"] });
  await writeTask(runtime, beta);
  await runImplementStep(runtime, beta, 2);
  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );

  return { runtime, checkout, alphaTip, integrationSha, records, state };
}

export async function parksBaseConflictWhenMarkersRemainPart2(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
  scope: Awaited<ReturnType<typeof parksBaseConflictWhenMarkersRemainPart1>>,
) {
  const { state, records, runtime, alphaTip, checkout, integrationSha } = scope;
  expect(state.tasks.beta!.status).toBe("parked");
  expect(causeText(state.tasks.beta!.cause)).toContain(
    "base-conflict: clash.txt",
  );
  const park = records.find(
    (record) => record.slug === "beta" && record.step === "park",
  );
  expect(park?.architect).toBe("main");
  expect(
    records.filter((r) => r.slug === "beta" && r.actor === "agent"),
  ).toHaveLength(1);
  expect(
    records.filter((r) => r.slug === "beta" && r.step === "review"),
  ).toHaveLength(0);
  const betaWt = path.join(runtime.paths.worktreeRoot, `${goal}-tasks`, "beta");
  expect(repo.git(["status", "--porcelain"], { cwd: betaWt }).stdout).toBe("");
  expect(
    repo.git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], {
      cwd: betaWt,
      allowFail: true,
    }).code,
  ).not.toBe(0);
  expect(fs.readFileSync(path.join(betaWt, "clash.txt"), "utf8")).toBe(
    "alpha\n",
  );
  expect(repo.git(["rev-parse", "factory-task/demo/beta"]).stdout.trim()).toBe(
    alphaTip,
  );
  expect(head(repo, checkout)).toBe(integrationSha);
}

export async function resolvesFirstTurnCreationConflictPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  parkAlpha(harness, "clash.txt", "alpha\n");
  scriptStallLeave(harness, ["alpha"]);
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const checkout = goalCheckout(repo, goal);
  await writeTask(runtime, task("alpha", { scope: ["clash.txt"] }));
  await runDispatch(runtime, { ...noBound, iteration: 1 });
  const integrationSha = commitIn(
    repo,
    checkout,
    "clash.txt",
    "integration\n",
    "factory: merge clashing task",
  );
  const probe = { sawMergeHead: false };
  harness.script((req, ctx) => {
    probe.sawMergeHead =
      repo.git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], {
        cwd: req.cwd!,
        allowFail: true,
      }).code === 0;
    fs.writeFileSync(
      path.join(req.cwd!, "clash.txt"),
      "alpha\nintegration\n",
      "utf8",
    );
    fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "beta resolved and implemented",
        changeSummary: "resolve clash.txt and add beta.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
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

  return { runtime, integrationSha, probe };
}

export async function resolvesFirstTurnCreationConflictPart2(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  scope: Awaited<ReturnType<typeof resolvesFirstTurnCreationConflictPart1>>,
) {
  const { runtime, probe, integrationSha } = scope;
  await writeTask(
    runtime,
    task("beta", { base: "alpha", scope: ["beta.txt"] }),
  );
  await runDispatch(runtime, { ...noBound, iteration: 2 });
  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.beta!.status).toBe("merged");
  expect(probe.sawMergeHead).toBe(true);
  const betaAgents = records.filter(
    (r) => r.slug === "beta" && r.actor === "agent" && r.endedAt,
  );
  expect(betaAgents).toHaveLength(3);
  // A continuation counts its own turns only; alpha's spend does not carry.
  expect(state.tasks.beta!.turns).toBe(3);
  const betaTip = repo
    .git(["rev-parse", "factory-task/demo/beta"])
    .stdout.trim();
  const parents = repo
    .git(["log", "--format=%P", "-1", betaTip])
    .stdout.trim()
    .split(" ");
  expect(parents).toHaveLength(2);
  expect(
    repo.git(["merge-base", "--is-ancestor", integrationSha, betaTip], {
      allowFail: true,
    }).code,
  ).toBe(0);
  expect(repo.git(["show", `${betaTip}:clash.txt`]).stdout).toBe(
    "alpha\nintegration",
  );

  return { ...scope, records };
}

export async function resolvesFirstTurnCreationConflictPart3(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  scope: Awaited<ReturnType<typeof resolvesFirstTurnCreationConflictPart2>>,
) {
  const { records, integrationSha } = scope;
  const impl = records
    .filter(
      (r) => r.slug === "beta" && r.step === "implement" && r.actor === "agent",
    )
    .sort((a, b) => a.seq - b.seq)[0]!;
  const advance = records
    .filter((r) => r.slug === "beta" && r.step === "base-advance")
    .sort((a, b) => a.seq - b.seq)[0]!;
  expect(advance.tree).toBe(impl.tree);
  const headTree = repo
    .git(["rev-parse", `${integrationSha}^{tree}`])
    .stdout.trim();
  expect(advance.headTree).toBe(headTree);
  expect(impl.base).toBe(integrationSha);
}
