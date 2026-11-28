import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import type { KernelRuntime, TaskFile } from "../../src/kernel/types.js";
import { commitIn } from "./base-sync-helpers.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  outcome,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";

const KERNEL = { name: "Kernel Test", email: "kernel@test" };

async function deriveState(runtime: KernelRuntime) {
  return derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
}

async function runStep(
  runtime: KernelRuntime,
  file: TaskFile,
  step: string,
  iteration = 1,
): Promise<void> {
  const state = (await deriveState(runtime)).tasks[file.slug];
  if (!state) throw new Error(`no derived state for ${file.slug}`);
  await executeTaskAction(
    runtime,
    file,
    { kind: "step", slug: file.slug, step, round: state.round },
    iteration,
    state,
  );
}

async function runChecks(
  runtime: KernelRuntime,
  file: TaskFile,
  iteration = 1,
): Promise<void> {
  const state = (await deriveState(runtime)).tasks[file.slug];
  if (!state) throw new Error(`no derived state for ${file.slug}`);
  await executeTaskAction(
    runtime,
    file,
    { kind: "checks", slug: file.slug },
    iteration,
    state,
  );
}

function taskWorktree(runtime: KernelRuntime, goal: string, slug: string) {
  return path.join(runtime.paths.worktreeRoot, `${goal}-tasks`, slug);
}

function branchTip(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
  slug: string,
): string {
  return repo.git(["rev-parse", `factory-task/${goal}/${slug}`]).stdout.trim();
}

function contains(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  ancestor: string,
  commit: string,
): boolean {
  return (
    repo.git(["merge-base", "--is-ancestor", ancestor, commit], {
      allowFail: true,
    }).code === 0
  );
}

function baseAdvances(
  records: Awaited<ReturnType<KernelRuntime["store"]["listRecords"]>>,
  slug: string,
) {
  return records.filter(
    (record) => record.slug === slug && record.step === "base-advance",
  );
}

describe("every check and turn starts on the goal head", () => {
  it(
    "runs the next check on a tree that includes the advanced head, once",
    checkSyncsToAdvancedHead,
    60_000,
  );
  it(
    "runs the next agentic turn on a tree that includes the advanced head",
    turnSyncsToAdvancedHead,
    60_000,
  );
  it(
    "hands a conflicting verdict-turn sync to one extra dev turn",
    verdictConflictGetsExtraTurn,
    60_000,
  );
  it(
    "hands a red check after a clean merge to the normal fix turn",
    redAfterMergeGetsFixTurn,
    60_000,
  );
  it(
    "resolves a conflicting fix turn in the dev turn and continues",
    fixConflictResolvesInTurn,
    60_000,
  );
});

async function checkSyncsToAdvancedHead(): Promise<void> {
  const { repo, goal } = setupFlowRepo({ identity: KERNEL });
  try {
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const checkout = goalCheckout(repo, goal);
    const alpha = task("alpha");
    await writeTask(runtime, alpha);
    harness.script((req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n", "utf8");
      ctx.writeOutcome(outcome({ summary: "alpha implemented" }));
      return fakeTurnResult(req);
    });
    await runStep(runtime, alpha, "implement");

    // Another task lands after alpha's branch was cut.
    const integrationSha = commitIn(
      repo,
      checkout,
      "merged-since.txt",
      "later\n",
      "factory: merge later task",
    );
    repo.git(["branch", "factory-task/demo/other", integrationSha]);

    await runChecks(runtime, alpha);
    const worktree = taskWorktree(runtime, goal, "alpha");
    const tip = branchTip(repo, goal, "alpha");
    expect(fs.existsSync(path.join(worktree, "merged-since.txt"))).toBe(true);
    expect(contains(repo, integrationSha, tip)).toBe(true);
    // A real merge commit, authored by the kernel, not a fast-forward.
    const shape = repo.git(["log", "-1", "--format=%an|%P", tip]).stdout.trim();
    expect(shape).toContain(KERNEL.name);
    expect(shape.split("|")[1]!.split(" ")).toHaveLength(2);
    // The goal branch and the other task's branch were not touched.
    expect(repo.git(["rev-parse", "factory/demo"]).stdout.trim()).toBe(
      integrationSha,
    );
    expect(branchTip(repo, goal, "other")).toBe(integrationSha);

    const green = (await runtime.store.listRecords()).filter(
      (record) =>
        record.slug === "alpha" &&
        record.step === "checks" &&
        record.ok === true,
    );
    expect(green.at(-1)?.tree).toBe(
      repo.git(["rev-parse", `${tip}^{tree}`]).stdout.trim(),
    );

    // A second check already contains the head: no second merge, no advance.
    const advances = baseAdvances(
      await runtime.store.listRecords(),
      "alpha",
    ).length;
    await runChecks(runtime, alpha);
    expect(branchTip(repo, goal, "alpha")).toBe(tip);
    expect(
      baseAdvances(await runtime.store.listRecords(), "alpha"),
    ).toHaveLength(advances);
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function turnSyncsToAdvancedHead(): Promise<void> {
  const { repo, goal } = setupFlowRepo({ identity: KERNEL });
  try {
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const checkout = goalCheckout(repo, goal);
    const alpha = task("alpha");
    await writeTask(runtime, alpha);
    harness.script((req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n", "utf8");
      ctx.writeOutcome(outcome({ summary: "alpha implemented" }));
      return fakeTurnResult(req);
    });
    await runStep(runtime, alpha, "implement");
    const integrationSha = commitIn(
      repo,
      checkout,
      "merged-since.txt",
      "later\n",
      "factory: merge later task",
    );

    const probe = { sawMerged: false };
    harness.script((req, ctx) => {
      probe.sawMerged = fs.existsSync(path.join(req.cwd!, "merged-since.txt"));
      ctx.writeOutcome(
        outcome({ summary: "alpha approved", verdict: "approve" }),
      );
      return fakeTurnResult(req);
    });
    await runStep(runtime, alpha, "review");

    expect(probe.sawMerged).toBe(true);
    const records = await runtime.store.listRecords();
    const review = records.find(
      (record) =>
        record.slug === "alpha" &&
        record.step === "review" &&
        record.actor === "agent",
    );
    expect(review?.outcome?.verdict).toBe("approve");
    expect(contains(repo, integrationSha, branchTip(repo, goal, "alpha"))).toBe(
      true,
    );
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function verdictConflictGetsExtraTurn(): Promise<void> {
  const { repo, goal } = setupFlowRepo({ identity: KERNEL });
  try {
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const checkout = goalCheckout(repo, goal);
    const beta = task("beta");
    await writeTask(runtime, beta);
    harness.script((req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
      ctx.writeOutcome(outcome({ summary: "beta implemented" }));
      return fakeTurnResult(req);
    });
    await runStep(runtime, beta, "implement");
    const integrationSha = commitIn(
      repo,
      checkout,
      "beta.txt",
      "integration owns beta\n",
      "factory: merge beta clash",
    );

    // A verdict turn must not resolve the merge: the review never runs and
    // the flow gets the implement step as its one extra dev turn.
    const callsBefore = harness.calls.length;
    await runStep(runtime, beta, "review");
    expect(harness.calls.length).toBe(callsBefore);
    const records = await runtime.store.listRecords();
    const sync = records.find(
      (record) => record.slug === "beta" && record.step === "sync",
    );
    expect(sync?.cause?.kind).toBe("base-conflict");
    expect(sync?.cause?.detail).toContain("beta.txt");
    expect(
      records.find(
        (record) => record.slug === "beta" && record.step === "park",
      ),
    ).toBeUndefined();
    const waiting = (await deriveState(runtime)).tasks.beta!;
    expect(waiting.phase).toBe("implement");
    expect(waiting.park).toBeUndefined();

    const probe = { sawAsk: false, sawMergeHead: false };
    harness.script((req, ctx) => {
      probe.sawAsk = req.prompt.includes("Conflicted files: beta.txt");
      probe.sawMergeHead =
        repo.git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], {
          cwd: req.cwd!,
          allowFail: true,
        }).code === 0;
      fs.writeFileSync(
        path.join(req.cwd!, "beta.txt"),
        "beta\nintegration owns beta\n",
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "beta resolved the conflict" }));
      return fakeTurnResult(req);
    });
    await runStep(runtime, beta, "implement");

    expect(probe.sawAsk).toBe(true);
    expect(probe.sawMergeHead).toBe(true);
    const after = (await deriveState(runtime)).tasks.beta!;
    expect(after.park).toBeUndefined();
    expect(after.phase).toBe("qa");
    expect(contains(repo, integrationSha, branchTip(repo, goal, "beta"))).toBe(
      true,
    );
    const devTurns = (await runtime.store.listRecords()).filter(
      (record) =>
        record.slug === "beta" &&
        record.step === "implement" &&
        record.actor === "agent" &&
        record.endedAt !== undefined,
    );
    expect(devTurns).toHaveLength(2);
    expect(
      repo.git(["merge-base", "--is-ancestor", integrationSha, "HEAD"], {
        cwd: taskWorktree(runtime, goal, "beta"),
      }).code,
    ).toBe(0);
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function redAfterMergeGetsFixTurn(): Promise<void> {
  const { repo, goal } = setupFlowRepo({
    identity: KERNEL,
    gates: [{ id: "red", command: "test ! -f merged-red.txt" }],
  });
  try {
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const checkout = goalCheckout(repo, goal);
    const delta = task("delta");
    await writeTask(runtime, delta);
    harness.script((req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "delta.txt"), "delta\n", "utf8");
      ctx.writeOutcome(outcome({ summary: "delta implemented" }));
      return fakeTurnResult(req);
    });
    await runStep(runtime, delta, "implement");

    // QA sends the work back, so a dev fix turn follows.
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "delta needs changes",
            qa: { verdict: "changes", findings: ["delta.txt:1 needs v2"] },
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "qa" }) },
    );
    await runStep(runtime, delta, "qa");

    // The goal head gains a file the task's gate rejects; the fix turn's
    // pre-turn sync merges it and its own check goes red.
    commitIn(
      repo,
      checkout,
      "merged-red.txt",
      "red\n",
      "factory: merge red tree",
    );
    const probe = { sawMerged: false };
    harness.script((req, ctx) => {
      probe.sawMerged = fs.existsSync(path.join(req.cwd!, "merged-red.txt"));
      fs.writeFileSync(path.join(req.cwd!, "delta.txt"), "delta v2\n", "utf8");
      ctx.writeOutcome(outcome({ summary: "delta fixed the request" }));
      return fakeTurnResult(req);
    });
    await runStep(runtime, delta, "implement");

    expect(probe.sawMerged).toBe(true);
    const red = (await runtime.store.listRecords()).find(
      (record) =>
        record.slug === "delta" &&
        record.step === "checks" &&
        record.ok === false,
    );
    expect(red?.checks?.some((check) => check.name === "red")).toBe(true);
    const waiting = (await deriveState(runtime)).tasks.delta!;
    expect(waiting.gateFix).toBe(true);
    expect(waiting.phase).toBe("implement");

    // The red buys one extra dev turn; it removes the merged red and the
    // normal check and flow continue.
    harness.script((req, ctx) => {
      fs.rmSync(path.join(req.cwd!, "merged-red.txt"));
      fs.writeFileSync(path.join(req.cwd!, "delta.txt"), "delta v3\n", "utf8");
      ctx.writeOutcome(outcome({ summary: "delta fixed the merged red" }));
      return fakeTurnResult(req);
    });
    await runStep(runtime, delta, "implement");

    const records = await runtime.store.listRecords();
    const checks = records.filter(
      (record) => record.slug === "delta" && record.step === "checks",
    );
    expect(checks.at(-1)?.ok).toBe(true);
    const after = (await deriveState(runtime)).tasks.delta!;
    expect(after.park).toBeUndefined();
    expect(after.phase).toBe("qa");
    expect(
      records.filter(
        (record) =>
          record.slug === "delta" &&
          record.step === "implement" &&
          record.actor === "agent" &&
          record.endedAt !== undefined,
      ),
    ).toHaveLength(3);
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function fixConflictResolvesInTurn(): Promise<void> {
  const { repo, goal } = setupFlowRepo({ identity: KERNEL });
  try {
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const checkout = goalCheckout(repo, goal);
    const gamma = task("gamma");
    await writeTask(runtime, gamma);
    harness.script((req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "gamma.txt"), "gamma\n", "utf8");
      ctx.writeOutcome(outcome({ summary: "gamma implemented" }));
      return fakeTurnResult(req);
    });
    await runStep(runtime, gamma, "implement");
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "gamma needs changes",
            qa: { verdict: "changes", findings: ["gamma.txt:1 needs v2"] },
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "qa" }) },
    );
    await runStep(runtime, gamma, "qa");
    const integrationSha = commitIn(
      repo,
      checkout,
      "gamma.txt",
      "integration owns gamma\n",
      "factory: merge gamma clash",
    );

    const probe = { sawAsk: false, sawMergeHead: false };
    harness.script((req, ctx) => {
      probe.sawAsk = req.prompt.includes("Conflicted files: gamma.txt");
      probe.sawMergeHead =
        repo.git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], {
          cwd: req.cwd!,
          allowFail: true,
        }).code === 0;
      fs.writeFileSync(
        path.join(req.cwd!, "gamma.txt"),
        "gamma\nintegration owns gamma\n",
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "gamma fixed on the merged tree" }));
      return fakeTurnResult(req);
    });
    await runStep(runtime, gamma, "implement");

    expect(probe.sawAsk).toBe(true);
    expect(probe.sawMergeHead).toBe(true);
    const after = (await deriveState(runtime)).tasks.gamma!;
    expect(after.park).toBeUndefined();
    expect(after.phase).toBe("qa");
    expect(contains(repo, integrationSha, branchTip(repo, goal, "gamma"))).toBe(
      true,
    );
    expect(
      (await runtime.store.listRecords()).filter(
        (record) =>
          record.slug === "gamma" &&
          record.step === "implement" &&
          record.actor === "agent" &&
          record.endedAt !== undefined,
      ),
    ).toHaveLength(2);
  } finally {
    cleanupFlowRepo(repo);
  }
}
