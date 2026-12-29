import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { commitIn } from "./base-sync-helpers.js";
import { deriveState, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  runTaskSteps,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const KERNEL = { name: "Kernel Test", email: "kernel@test" };
const done = (summary: string) =>
  outcome({ summary, changeSummary: summary, ending: { ending: "integrate" } });

function taskWorktree(runtime: KernelRuntime, goal: string, slug: string) {
  return path.join(runtime.paths.worktreeRoot, `${goal}-tasks`, slug);
}

function breakWorktreeAt(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  worktree: string,
): void {
  fs.writeFileSync(
    path.join(worktree, "broken.txt"),
    "ours\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> main\n",
    "utf8",
  );
  repo.git(["add", "broken.txt"], { cwd: worktree });
  repo.git(["commit", "-m", "factory: leave conflict markers"], {
    cwd: worktree,
  });
}

describe("refused branch sync signals the stopped-task settler", () => {
  it("records a refused pre-check sync as a conflict pending signal the settler settles", async () => {
    const { repo, goal } = setupFlowRepo({ identity: KERNEL });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const checkout = goalCheckout(repo, goal);
      const alpha = task("alpha");
      await writeTask(runtime, alpha);
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n", "utf8");
        ctx.writeOutcome(done("alpha implemented"));
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, alpha, ["implement"]);
      breakWorktreeAt(repo, taskWorktree(runtime, goal, "alpha"));
      commitIn(
        repo,
        checkout,
        "later.txt",
        "later\n",
        "factory: merge later work",
      );

      await executeTaskAction(
        runtime,
        alpha,
        { kind: "checks", slug: alpha.slug },
        1,
        (await deriveState(runtime)).tasks.alpha!,
      );

      const records = await runtime.store.listRecords();
      expect(
        records.find(
          (record) => record.slug === "alpha" && record.step === "park",
        ),
      ).toBeUndefined();
      const failedSyncs = records.filter(
        (record) =>
          record.slug === "alpha" &&
          record.step === "sync" &&
          record.ok === false,
      );
      expect(failedSyncs).toHaveLength(1);
      expect(failedSyncs[0]?.cause?.kind).toBe("conflict");
      expect(failedSyncs[0]?.cause?.detail).toContain("broken.txt");
      const waiting = (await deriveState(runtime)).tasks.alpha!;
      expect(waiting.park).toBeUndefined();
      expect(waiting.phase).toBe("stopped-task-settler");
      expect(waiting.pendingSignal?.kind).toBe("conflict");
      expect(waiting.pendingSignal?.evidence).toContain("branch sync refused");
      expect(waiting.pendingSignal?.evidence).toContain("broken.txt");

      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "the worktree needs a fix",
              verdict: "changes",
              ending: { ending: "integrate" },
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "alpha", step: "stopped-task-settler" }) },
      );
      await runTaskSteps(runtime, alpha, ["stopped-task-settler"]);

      const after = (await deriveState(runtime)).tasks.alpha!;
      expect(after.park).toBeUndefined();
      expect(after.pendingSignal).toBeUndefined();
      expect(after.phase).toBe("implement");
      expect(after.round).toBe(2);
      const worktree = taskWorktree(runtime, goal, "alpha");
      const probe = { sawMarkers: false };
      harness.script(
        (req, ctx) => {
          const broken = path.join(req.cwd!, "broken.txt");
          probe.sawMarkers =
            fs.existsSync(broken) &&
            fs.readFileSync(broken, "utf8").includes("<<<<<<<");
          fs.writeFileSync(broken, "resolved\n", "utf8");
          ctx.writeOutcome(done("alpha cleared conflict markers"));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "alpha", step: "implement" }) },
      );
      const callsBeforeFollowUp = harness.calls.length;
      await runTaskSteps(runtime, alpha, ["implement"]);
      expect(harness.calls.length).toBe(callsBeforeFollowUp + 1);
      expect(probe.sawMarkers).toBe(true);
      const settled = (await deriveState(runtime)).tasks.alpha!;
      expect(settled.park).toBeUndefined();
      expect(settled.pendingSignal).toBeUndefined();
      expect(settled.phase).toBe("qa");
      expect(fs.readFileSync(path.join(worktree, "broken.txt"), "utf8")).toBe(
        "resolved\n",
      );
      expect(fs.existsSync(path.join(worktree, "later.txt"))).toBe(true);
      const finalRecords = await runtime.store.listRecords();
      expect(
        finalRecords.filter(
          (record) =>
            record.slug === "alpha" &&
            record.step === "sync" &&
            record.ok === false,
        ),
      ).toHaveLength(1);
      expect(
        finalRecords.filter(
          (record) =>
            record.slug === "alpha" &&
            record.step === "stopped-task-settler" &&
            record.actor === "agent" &&
            record.endedAt !== undefined,
        ),
      ).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("refused branch sync at an agent step", () => {
  it("records a refused pre-turn sync without running the turn and hands it to the settler", async () => {
    const { repo, goal } = setupFlowRepo({ identity: KERNEL });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const checkout = goalCheckout(repo, goal);
      const beta = task("beta");
      await writeTask(runtime, beta);
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
        ctx.writeOutcome(done("beta implemented"));
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, beta, ["implement"]);
      await executeTaskAction(
        runtime,
        beta,
        { kind: "checks", slug: beta.slug },
        1,
        (await deriveState(runtime)).tasks.beta!,
      );
      breakWorktreeAt(repo, taskWorktree(runtime, goal, "beta"));
      commitIn(
        repo,
        checkout,
        "later.txt",
        "later\n",
        "factory: merge later work",
      );

      const callsBefore = harness.calls.length;
      await runTaskSteps(runtime, beta, ["review"]);
      expect(harness.calls.length).toBe(callsBefore);
      const records = await runtime.store.listRecords();
      expect(
        records.find(
          (record) => record.slug === "beta" && record.step === "park",
        ),
      ).toBeUndefined();
      const waiting = (await deriveState(runtime)).tasks.beta!;
      expect(waiting.phase).toBe("stopped-task-settler");
      expect(waiting.pendingSignal?.kind).toBe("conflict");
      expect(waiting.pendingSignal?.evidence).toContain("branch sync refused");
      expect(waiting.pendingSignal?.evidence).toContain("broken.txt");

      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "park the broken branch",
              verdict: "reject",
              ending: { ending: "integrate" },
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "beta", step: "stopped-task-settler" }) },
      );
      await runTaskSteps(runtime, beta, ["stopped-task-settler"]);

      const parked = (await deriveState(runtime)).tasks.beta!;
      expect(parked.phase).toBe("parked");
      expect(parked.park?.kind).toBe("conflict");
      expect(parked.park?.detail).toContain("branch sync refused");
      expect(parked.park?.detail).toContain("the settler rejected");
      const state = (await deriveState(runtime)).tasks.beta!;
      await executeTaskAction(
        runtime,
        beta,
        { kind: "park", slug: beta.slug, cause: parked.park! },
        1,
        state,
      );
      const parkRecords = (await runtime.store.listRecords()).filter(
        (record) => record.slug === "beta" && record.step === "park",
      );
      expect(parkRecords).toHaveLength(1);
      expect(parkRecords[0]?.cause?.detail).toContain("branch sync refused");
      expect(parkRecords[0]?.cause?.detail).toContain("the settler rejected");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("runs the approved implement turn after a refused pre-turn sync", async () => {
    const { repo, goal } = setupFlowRepo({ identity: KERNEL });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const checkout = goalCheckout(repo, goal);
      const gamma = task("gamma");
      await writeTask(runtime, gamma);
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "gamma.txt"), "gamma\n", "utf8");
        ctx.writeOutcome(done("gamma implemented"));
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, gamma, ["implement"]);
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "gamma needs changes",
              qa: { verdict: "changes", findings: ["gamma.txt:1 needs v2"] },
              ending: { ending: "integrate" },
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "gamma", step: "qa" }) },
      );
      await runTaskSteps(runtime, gamma, ["qa"]);

      const worktree = taskWorktree(runtime, goal, "gamma");
      breakWorktreeAt(repo, worktree);
      commitIn(
        repo,
        checkout,
        "later.txt",
        "later\n",
        "factory: merge later work",
      );
      const callsBeforeRefusal = harness.calls.length;
      await runTaskSteps(runtime, gamma, ["implement"]);
      expect(harness.calls.length).toBe(callsBeforeRefusal);
      const waiting = (await deriveState(runtime)).tasks.gamma!;
      expect(waiting.phase).toBe("stopped-task-settler");
      expect(waiting.pendingSignal?.kind).toBe("conflict");
      expect(waiting.pendingSignal?.evidence).toContain("branch sync refused");

      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "the branch is sufficient",
              verdict: "approve",
              ending: { ending: "integrate" },
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "gamma", step: "stopped-task-settler" }) },
      );
      await runTaskSteps(runtime, gamma, ["stopped-task-settler"]);
      const approved = (await deriveState(runtime)).tasks.gamma!;
      expect(approved.park).toBeUndefined();
      expect(approved.pendingSignal).toBeUndefined();
      expect(approved.phase).toBe("implement");

      const probe = { sawMarkers: false };
      harness.script(
        (req, ctx) => {
          const broken = path.join(req.cwd!, "broken.txt");
          probe.sawMarkers =
            fs.existsSync(broken) &&
            fs.readFileSync(broken, "utf8").includes("<<<<<<<");
          fs.writeFileSync(broken, "resolved\n", "utf8");
          ctx.writeOutcome(done("gamma cleared conflict markers"));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "gamma", step: "implement" }) },
      );
      const callsBeforeFollowUp = harness.calls.length;
      await runTaskSteps(runtime, gamma, ["implement"]);
      expect(harness.calls.length).toBe(callsBeforeFollowUp + 1);
      expect(probe.sawMarkers).toBe(true);
      const settled = (await deriveState(runtime)).tasks.gamma!;
      expect(settled.park).toBeUndefined();
      expect(settled.pendingSignal).toBeUndefined();
      expect(settled.phase).toBe("qa");
      expect(fs.readFileSync(path.join(worktree, "broken.txt"), "utf8")).toBe(
        "resolved\n",
      );
      expect(fs.existsSync(path.join(worktree, "later.txt"))).toBe(true);
      const failedSyncs = (await runtime.store.listRecords()).filter(
        (record) =>
          record.slug === "gamma" &&
          record.step === "sync" &&
          record.ok === false,
      );
      expect(failedSyncs).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("refused branch sync at a verdict step", () => {
  it("runs the approved review turn and follow-up implement after a refused pre-turn sync", async () => {
    const { repo, goal } = setupFlowRepo({ identity: KERNEL });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const checkout = goalCheckout(repo, goal);
      const delta = task("delta");
      await writeTask(runtime, delta);
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "delta.txt"), "delta\n", "utf8");
        ctx.writeOutcome(done("delta implemented"));
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, delta, ["implement"]);
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "delta passes qa",
              qa: { verdict: "accept" },
              ending: { ending: "integrate" },
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: delta.slug, step: "qa" }) },
      );
      await runTaskSteps(runtime, delta, ["qa"]);

      const worktree = taskWorktree(runtime, goal, delta.slug);
      breakWorktreeAt(repo, worktree);
      commitIn(
        repo,
        checkout,
        "later.txt",
        "later\n",
        "factory: merge later work",
      );

      const callsBeforeRefusal = harness.calls.length;
      await runTaskSteps(runtime, delta, ["review"]);
      expect(harness.calls.length).toBe(callsBeforeRefusal);
      const waiting = (await deriveState(runtime)).tasks.delta!;
      expect(waiting.park).toBeUndefined();
      expect(waiting.phase).toBe("stopped-task-settler");
      expect(waiting.pendingSignal?.kind).toBe("conflict");
      expect(waiting.pendingSignal?.evidence).toContain("branch sync refused");
      expect(waiting.pendingSignal?.evidence).toContain("broken.txt");

      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "the branch is sufficient",
              verdict: "approve",
              ending: { ending: "integrate" },
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: delta.slug, step: "stopped-task-settler" }) },
      );
      await runTaskSteps(runtime, delta, ["stopped-task-settler"]);
      const approved = (await deriveState(runtime)).tasks.delta!;
      expect(approved.park).toBeUndefined();
      expect(approved.pendingSignal).toBeUndefined();
      expect(approved.phase).toBe("review");

      const probe = { reviewCalls: 0, sawMarkers: false };
      harness.script(
        (req, ctx) => {
          probe.reviewCalls += 1;
          ctx.writeOutcome(
            outcome({
              summary: "review requests changes",
              changeSummary: "request conflict marker cleanup",
              verdict: "changes",
              findings: ["broken.txt has conflict markers"],
              ending: { ending: "integrate" },
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: delta.slug, step: "review" }) },
      );
      const callsBeforeReview = harness.calls.length;
      await runTaskSteps(runtime, delta, ["review"]);
      expect(harness.calls.length).toBe(callsBeforeReview + 1);
      expect(probe.reviewCalls).toBe(1);
      const afterReview = (await deriveState(runtime)).tasks.delta!;
      expect(afterReview.park).toBeUndefined();
      expect(afterReview.pendingSignal).toBeUndefined();
      expect(afterReview.phase).toBe("implement");

      harness.script(
        (req, ctx) => {
          const broken = path.join(req.cwd!, "broken.txt");
          probe.sawMarkers =
            fs.existsSync(broken) &&
            fs.readFileSync(broken, "utf8").includes("<<<<<<<");
          fs.writeFileSync(broken, "resolved\n", "utf8");
          ctx.writeOutcome(done("delta cleared conflict markers"));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: delta.slug, step: "implement" }) },
      );
      const callsBeforeFollowUp = harness.calls.length;
      await runTaskSteps(runtime, delta, ["implement"]);
      expect(harness.calls.length).toBe(callsBeforeFollowUp + 1);
      expect(probe.sawMarkers).toBe(true);
      const settled = (await deriveState(runtime)).tasks.delta!;
      expect(settled.park).toBeUndefined();
      expect(settled.pendingSignal).toBeUndefined();
      expect(settled.phase).toBe("qa");
      expect(fs.readFileSync(path.join(worktree, "broken.txt"), "utf8")).toBe(
        "resolved\n",
      );
      expect(fs.existsSync(path.join(worktree, "later.txt"))).toBe(true);
      const finalRecords = await runtime.store.listRecords();
      expect(
        finalRecords.filter(
          (record) =>
            record.slug === delta.slug &&
            record.step === "sync" &&
            record.ok === false,
        ),
      ).toHaveLength(1);
      expect(
        finalRecords.filter(
          (record) =>
            record.slug === delta.slug &&
            record.step === "stopped-task-settler" &&
            record.actor === "agent" &&
            record.endedAt !== undefined,
        ),
      ).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
