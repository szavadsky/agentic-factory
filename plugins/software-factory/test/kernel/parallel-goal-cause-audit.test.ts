import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { drainAllows } from "../../src/kernel/dispatch-admit.js";
import { waveEnd } from "../../src/kernel/dispatch-end.js";
import type {
  DispatchResult,
  DispatchState,
} from "../../src/kernel/dispatch-types.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { LiveSteerSessions } from "../../src/kernel/sessions.js";
import { candidatesSpanEpics } from "../../src/kernel/steward/candidates.js";
import type { StewardCandidate } from "../../src/kernel/steward/types.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { cause, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  outcome,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { seedConcernRaise } from "./dev-cicd-dispatch-helpers.js";
import { noBound } from "../helpers/consult-bound.js";

const ALIASES = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

const FLAG_ON = {
  hierarchy: { depth: 2, allowParallelArchitectFlows: true },
};

const RED_HEAD_GATE = { id: "check", command: "test -f check.txt" };

/** The dispatch state one wave end reads, with the flag-on maps empty as dispatch starts them. */
function dispatchState(
  runtime: KernelRuntime,
  started: readonly string[] = [],
): DispatchState {
  return {
    runtime,
    opts: { iteration: 1, ...noBound },
    iteration: 1,
    taskTurnsStarted: 0,
    planCheckFindings: [],
    running: new Map(),
    started: new Set(started),
    infra: new Map(),
    cancelled: false,
    epicDrains: new Map(),
    epicConsultsInFlight: new Set(),
    boundarySteers: new Set(),
    seenSteers: new Set(),
    holds: [],
    liveSteers: new LiveSteerSessions(),
    sleep: async () => {},
    now: Date.now,
    launchStartedAt: Date.now(),
    launchSeqAfter: 0,
    usdLimit: runtime.limits.iterationUsd,
  };
}

/** One wave end with nothing running: the loop's "no candidate started" call. */
async function endWave(runtime: KernelRuntime, state: DispatchState) {
  return waveEnd(
    state,
    derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    ),
    0,
    new Set(),
  );
}

async function parked(
  runtime: KernelRuntime,
  slug: string,
  text: string,
): Promise<void> {
  await runtime.store.appendRecord(
    scriptMeta(1, "park", { slug, round: 1, revision: 0 }),
    { ok: true, cause: cause(text) },
  );
}

/** Commits `file` with `content` in a task's worktree, so the branch carries it. */
function commitOnBranch(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  worktree: string,
  file: string,
  content: string,
  message: string,
): void {
  fs.writeFileSync(path.join(worktree, file), content, "utf8");
  repo.git(["add", "-A"], { cwd: worktree });
  repo.git(["commit", "-m", message], { cwd: worktree });
}

/** Commits `file` on the integration head, moving it under the task branches. */
function commitOnHead(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  checkout: string,
  file: string,
  content: string,
  message: string,
): void {
  const target = path.join(checkout, file);
  // An empty content removes the file: the red-head fixture loses its gated file.
  if (content === "") fs.rmSync(target);
  else fs.writeFileSync(target, content, "utf8");
  repo.git(["add", "-A"], { cwd: checkout });
  repo.git(["commit", "-m", message], { cwd: checkout });
}

function expectRefusedEverywhere(
  state: DispatchState,
  epicTasks: readonly { slug: string; epic?: string }[],
): void {
  for (const epicTask of epicTasks) {
    expect(
      drainAllows(state, task(epicTask.slug, { epic: epicTask.epic })),
    ).toBe(false);
  }
  expect(drainAllows(state, task("goal-level"))).toBe(false);
}

describe("flag-on goal-wide causes keep the goal drain", () => {
  it("drains on a red goal branch the steward could not repair", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: ALIASES,
      process: FLAG_ON,
      gates: [RED_HEAD_GATE],
    });
    const checkout = goalCheckout(repo, goal);
    repo.writeFile("check.txt", "base\n");
    repo.git(["add", "check.txt"]);
    repo.git(["commit", "-m", "seed the gate file on the base"]);
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({ summary: "left the red for the architect" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "steward" }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const alpha = task("e1.alpha", { epic: "e1" });
      const beta = task("e2.beta", { epic: "e2" });
      await writeTask(runtime, alpha);
      await writeTask(runtime, beta);
      await ensureTaskWorktree(runtime, alpha);
      commitOnHead(
        repo,
        checkout,
        "check.txt",
        "",
        "remove the gate file on the integration head",
      );
      await parked(runtime, alpha.slug, "gates: check");

      const state = dispatchState(runtime, [alpha.slug]);
      const wave = await endWave(runtime, state);

      expect(wave).toBe("continue");
      expect(state.drain).toBeDefined();
      expect(state.drain?.kind).toBe("gates");
      expect(state.drain?.detail).toContain("goal head red");
      expectRefusedEverywhere(state, [beta]);
      // A started task finishes its flow; the drain never revokes it.
      expect(drainAllows(state, alpha)).toBe(true);
      // The next pass ends the wave on the goal drain instead of admitting.
      const settled = await endWave(runtime, state);
      expect((settled as DispatchResult).reason).toBe("drained");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("drains on a red goal branch when kept-land owns every gates tip", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: ALIASES,
      process: FLAG_ON,
      gates: [RED_HEAD_GATE],
    });
    const checkout = goalCheckout(repo, goal);
    repo.writeFile("check.txt", "base\n");
    repo.git(["add", "check.txt"]);
    repo.git(["commit", "-m", "seed the gate file on the base"]);
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const alpha = task("e1.alpha", { epic: "e1" });
      const beta = task("e2.beta", { epic: "e2" });
      await writeTask(runtime, alpha);
      await writeTask(runtime, beta);
      await ensureTaskWorktree(runtime, alpha);
      commitOnHead(
        repo,
        checkout,
        "check.txt",
        "",
        "remove the gate file on the integration head",
      );
      const meta = {
        iteration: 1,
        slug: alpha.slug,
        step: "implement",
        round: 1,
        actor: "agent" as const,
        alias: "implementer",
        model: { id: "fake" },
      };
      const tip = "kept-land-owned-tip";
      await runtime.store.appendRecord(meta, {
        ok: true,
        commit: tip,
        outcome: outcome({ summary: "implemented" }),
      });
      await runtime.store.appendRecord(
        { ...meta, step: "review", alias: "reviewer" },
        {
          ok: true,
          commit: tip,
          outcome: outcome({ summary: "approved", verdict: "approve" }),
        },
      );
      await parked(runtime, alpha.slug, "gates: check");

      const state = dispatchState(runtime);
      const wave = await endWave(runtime, state);

      expect((wave as DispatchResult).reason).toBe("drained");
      expect(state.drain?.kind).toBe("gates");
      expect(state.drain?.detail).toContain("goal head red");
      expectRefusedEverywhere(state, [beta]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("drains on an open cicdConcern", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: ALIASES,
      process: FLAG_ON,
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await seedConcernRaise(repo, runtime, "dev-1", {
        kind: "failing",
        summary: "goal-branch CI workflow fails on tests gate",
      });
      const dev = task("dev-1");
      const alpha = task("e1.alpha", { epic: "e1" });
      const beta = task("e2.beta", { epic: "e2" });
      await writeTask(runtime, dev);
      await writeTask(runtime, alpha);
      await writeTask(runtime, beta);

      const state = dispatchState(runtime, [dev.slug]);
      const wave = await endWave(runtime, state);

      expect(wave).not.toBe("continue");
      expect((wave as DispatchResult).reason).toBe("drained");
      expect(state.drain?.detail).toContain(
        "open CI/CD concern (failing): goal-branch CI workflow fails on tests gate",
      );
      expectRefusedEverywhere(state, [alpha, beta]);
      expect(drainAllows(state, dev)).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("drains on a cross-epic conflict the steward could not settle", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: ALIASES,
      process: FLAG_ON,
    });
    const checkout = goalCheckout(repo, goal);
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "could not settle the merge" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "steward" }), fallback: true },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const alpha = task("e1.alpha", { epic: "e1" });
      const beta = task("e2.beta", { epic: "e2" });
      await writeTask(runtime, alpha);
      await writeTask(runtime, beta);
      for (const [file, epicTask] of [
        ["alpha.txt", alpha],
        ["beta.txt", beta],
      ] as const) {
        const worktree = await ensureTaskWorktree(runtime, epicTask);
        commitOnBranch(
          repo,
          worktree.path,
          file,
          "task\n",
          `${epicTask.slug} work`,
        );
      }
      for (const file of ["alpha.txt", "beta.txt"]) {
        commitOnHead(repo, checkout, file, "head\n", `head change ${file}`);
      }
      await parked(runtime, alpha.slug, "conflict: alpha.txt");
      await parked(runtime, beta.slug, "conflict: beta.txt");

      const state = dispatchState(runtime, [alpha.slug]);
      const wave = await endWave(runtime, state);

      expect(wave).toBe("continue");
      expect(state.drain?.kind).toBe("conflict");
      expect(state.drain?.detail).toContain("cross-epic");
      expectRefusedEverywhere(state, [beta]);
      expect(drainAllows(state, alpha)).toBe(true);
      const settled = await endWave(runtime, state);
      expect((settled as DispatchResult).reason).toBe("drained");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("drains on a top-architect need the goal checker raises", async () => {
    const { repo, goal, goalDir } = setupFlowRepo({
      aliases: ALIASES,
      process: FLAG_ON,
      limits: { planCheckRounds: 1 },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "beta's dep is dead",
              planCheck: {
                verdict: "progress",
                evidence: [
                  {
                    item: "beta",
                    status: "missing",
                    evidence: "beta depends on gone, which no task declares",
                  },
                ],
                followUps: [
                  {
                    kind: "cancel",
                    slug: "beta",
                    reason: "the dead dep is not derivable from the plan",
                  },
                ],
              },
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: PLAN_CHECK_STEP }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "left beta for the architect",
              planCheckRoutes: [
                {
                  slug: "beta",
                  action: "leave",
                  reason: "the dead dep is not the plan's to derive",
                },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const beta = task("beta", { deps: ["gone"] });
      const alpha = task("e1.alpha", { epic: "e1" });
      const gamma = task("e2.gamma", { epic: "e2" });
      await writeTask(runtime, beta);
      await writeTask(runtime, alpha);
      await writeTask(runtime, gamma);
      fs.writeFileSync(
        path.join(goalDir, "plan.md"),
        "# Plan\n\n- beta — Beta.\n- e1.alpha — Alpha.\n- e2.gamma — Gamma.\n",
        "utf8",
      );

      const state = dispatchState(runtime, [beta.slug]);
      const wave = await endWave(runtime, state);

      expect(wave).not.toBe("continue");
      expect((wave as DispatchResult).reason).toBe("drained");
      expect(state.drain?.detail).toContain(
        'PM ladder routed to the architect: task "beta" depends on missing task "gone"',
      );
      expectRefusedEverywhere(state, [alpha, gamma]);
      expect(drainAllows(state, beta)).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("leaves a red goal branch to the flag-off boundary stop", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: ALIASES,
      gates: [RED_HEAD_GATE],
    });
    const checkout = goalCheckout(repo, goal);
    repo.writeFile("check.txt", "base\n");
    repo.git(["add", "check.txt"]);
    repo.git(["commit", "-m", "seed the gate file on the base"]);
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({ summary: "left the red for the architect" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "steward" }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const alpha = task("e1.alpha", { epic: "e1" });
      await writeTask(runtime, alpha);
      await ensureTaskWorktree(runtime, alpha);
      commitOnHead(
        repo,
        checkout,
        "check.txt",
        "",
        "remove the gate file on the integration head",
      );
      await parked(runtime, alpha.slug, "gates: check");

      const state = dispatchState(runtime);
      const wave = await endWave(runtime, state);

      expect(wave).toBe("continue");
      expect(state.drain).toBeUndefined();
      expect(drainAllows(state, task("e2.beta", { epic: "e2" }))).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});

describe("steward candidate epic span", () => {
  it("flags a conflict set that crosses epics or touches goal-level work", () => {
    const tasks = [
      task("e1-a", { epic: "e1" }),
      task("e1-b", { epic: "e1" }),
      task("e2-c", { epic: "e2" }),
      task("goal-d"),
    ];
    const conflict = (slug: string): StewardCandidate => ({
      slug,
      kind: "conflict",
    });
    expect(candidatesSpanEpics(tasks, [])).toBe(false);
    expect(candidatesSpanEpics(tasks, [conflict("e1-a")])).toBe(false);
    expect(
      candidatesSpanEpics(tasks, [conflict("e1-a"), conflict("e1-b")]),
    ).toBe(false);
    expect(
      candidatesSpanEpics(tasks, [conflict("e1-a"), conflict("e2-c")]),
    ).toBe(true);
    expect(candidatesSpanEpics(tasks, [conflict("goal-d")])).toBe(true);
  });
});
