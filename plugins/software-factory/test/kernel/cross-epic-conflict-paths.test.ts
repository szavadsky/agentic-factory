import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { waveEnd } from "../../src/kernel/dispatch-end.js";
import type { DispatchState } from "../../src/kernel/dispatch-types.js";
import { LiveSteerSessions } from "../../src/kernel/sessions.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { baseConflictsOnOtherEpicWork } from "../../src/kernel/steward/cross-epic.js";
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

const ALIASES = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  steward: { harness: "fake", model: "fake-steward" },
};

const FLAG_ON = {
  hierarchy: { depth: 2, allowParallelArchitectFlows: true },
};

async function parked(
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  slug: string,
  text: string,
): Promise<void> {
  await runtime.store.appendRecord(
    scriptMeta(1, "park", { slug, round: 1, revision: 0 }),
    { ok: true, cause: cause(text) },
  );
}

function commitOnHead(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  checkout: string,
  file: string,
  content: string,
  message: string,
): void {
  fs.writeFileSync(path.join(checkout, file), content, "utf8");
  repo.git(["add", "-A"], { cwd: checkout });
  repo.git(["commit", "-m", message], { cwd: checkout });
}

/** The dispatch state one wave end reads, with the flag-on maps empty as dispatch starts them. */
function dispatchState(
  runtime: KernelRuntime,
  started: readonly string[],
): DispatchState {
  return {
    runtime,
    opts: { iteration: 1 },
    iteration: 1,
    taskTurnsStarted: 0,
    planCheckFindings: [],
    running: new Map(),
    started: new Set(started),
    infra: new Map(),
    cancelled: false,
    epicDrains: new Map(),
    epicConsultsInFlight: new Set(),
    seenSteers: new Set(),
    holds: [],
    liveSteers: new LiveSteerSessions(),
    sleep: async () => {},
    launchStartedAt: Date.now(),
    launchSeqAfter: 0,
    usdLimit: runtime.limits.iterationUsd,
  };
}

interface Landing {
  slug: string;
  file: string;
}

/**
 * e1.alpha parked on a base conflict over `conflictFiles`. `before` landings
 * precede its worktree (so its merge base contains them), `after` landings
 * follow it; `branchFile` also gives the branch its own change.
 */
async function scenario(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: ReturnType<typeof setupFlowRepo>["goal"],
  opts: {
    before?: readonly Landing[];
    after: readonly Landing[];
    conflictFiles: string;
    branchFile?: string;
  },
) {
  const checkout = goalCheckout(repo, goal);
  const land = (landings: readonly Landing[]) => {
    for (const landing of landings)
      commitOnHead(
        repo,
        checkout,
        landing.file,
        `${landing.slug}\n`,
        `factory: merge ${landing.slug}`,
      );
  };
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
  const tasks = [
    alpha,
    task("e1.sibling", { epic: "e1" }),
    task("e2.beta", { epic: "e2" }),
    task("goal-level"),
  ];
  for (const t of tasks) await writeTask(runtime, t);
  land(opts.before ?? []);
  const worktree = await ensureTaskWorktree(runtime, alpha);
  if (opts.branchFile) {
    fs.writeFileSync(path.join(worktree.path, opts.branchFile), "task\n");
    repo.git(["add", "-A"], { cwd: worktree.path });
    repo.git(["commit", "-m", "alpha work"], { cwd: worktree.path });
  }
  land(opts.after);
  await parked(runtime, alpha.slug, `base-conflict: ${opts.conflictFiles}`);
  return { runtime, alpha, tasks };
}

async function currentState(runtime: KernelRuntime) {
  return derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
}

describe("base conflict attributed through the goal branch's merges", () => {
  async function attribute(
    opts: Parameters<typeof scenario>[2],
  ): Promise<boolean> {
    const { repo, goal } = setupFlowRepo({
      aliases: ALIASES,
      process: FLAG_ON,
    });
    try {
      const { runtime, alpha, tasks } = await scenario(repo, goal, opts);
      return await baseConflictsOnOtherEpicWork(
        runtime,
        tasks,
        await currentState(runtime),
        [{ slug: alpha.slug, kind: "conflict" }],
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }

  it("is goal-wide when another epic's merge changed the paths", async () => {
    expect(
      await attribute({
        after: [{ slug: "e2.beta", file: "shared.txt" }],
        conflictFiles: "shared.txt",
      }),
    ).toBe(true);
  }, 60_000);

  it("is goal-wide when a goal-level merge changed the paths", async () => {
    expect(
      await attribute({
        after: [{ slug: "goal-level", file: "shared.txt" }],
        conflictFiles: "shared.txt",
      }),
    ).toBe(true);
  }, 60_000);

  it("stays epic-scoped when only the own epic's merges changed the paths", async () => {
    expect(
      await attribute({
        after: [
          { slug: "e1.sibling", file: "shared.txt" },
          { slug: "e2.beta", file: "unrelated.txt" },
        ],
        conflictFiles: "shared.txt",
      }),
    ).toBe(false);
  }, 60_000);

  it("ignores another epic's merge that precedes the candidate's base", async () => {
    expect(
      await attribute({
        before: [{ slug: "e2.beta", file: "shared.txt" }],
        after: [{ slug: "e1.sibling", file: "shared.txt" }],
        conflictFiles: "shared.txt",
      }),
    ).toBe(false);
  }, 60_000);
});

describe("a single base-conflict candidate at the wave end", () => {
  async function drainAfter(landing: Landing) {
    const { repo, goal } = setupFlowRepo({
      aliases: ALIASES,
      process: FLAG_ON,
    });
    try {
      const { runtime, alpha } = await scenario(repo, goal, {
        after: [landing],
        conflictFiles: "alpha.txt",
        branchFile: "alpha.txt",
      });
      const state = dispatchState(runtime, [alpha.slug]);
      await waveEnd(state, await currentState(runtime), 0, new Set());
      return state.drain;
    } finally {
      cleanupFlowRepo(repo);
    }
  }

  it("drains the goal when another epic's landing changed its paths", async () => {
    const drain = await drainAfter({ slug: "e2.beta", file: "alpha.txt" });
    expect(drain?.kind).toBe("conflict");
    expect(drain?.detail).toContain("cross-epic");
  }, 60_000);

  it("leaves the goal running when only its own epic landed on its paths", async () => {
    expect(
      await drainAfter({ slug: "e1.sibling", file: "alpha.txt" }),
    ).toBeUndefined();
  }, 60_000);
});
