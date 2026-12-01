import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { waveEnd } from "../../src/kernel/dispatch-end.js";
import type { DispatchState } from "../../src/kernel/dispatch-types.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { LiveSteerSessions } from "../../src/kernel/sessions.js";
import { baseConflictsOnOtherEpicWork } from "../../src/kernel/steward/cross-epic.js";
import { runSteward } from "../../src/kernel/steward/run.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  ensureTaskWorktree,
  taskBranchName,
} from "../../src/kernel/worktree.js";
import { cause, task } from "./helpers.js";
import {
  commitOnBranch,
  makeRepoSetRuntime,
  makeWorkspace,
} from "./multirepo-landing-helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  outcome,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { noBound } from "../helpers/consult-bound.js";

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

const FLAG_OFF = {
  hierarchy: { depth: 2, allowParallelArchitectFlows: false },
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
    mutate?: (
      runtime: Awaited<ReturnType<typeof makeRuntime>>,
    ) => Promise<void>;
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
  if (opts.mutate) await opts.mutate(runtime);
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
  async function drainAfter(
    landing: Landing,
    mutate?: (runtime: KernelRuntime) => Promise<void>,
  ) {
    const { repo, goal } = setupFlowRepo({
      aliases: ALIASES,
      process: FLAG_ON,
    });
    try {
      const { runtime, alpha } = await scenario(repo, goal, {
        after: [landing],
        conflictFiles: "alpha.txt",
        branchFile: "alpha.txt",
        ...(mutate ? { mutate } : {}),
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

  it("drains the goal when the landing has no task file", async () => {
    const drain = await drainAfter({ slug: "e9.ghost", file: "alpha.txt" });
    expect(drain?.kind).toBe("conflict");
    expect(drain?.detail).toContain("cross-epic");
  }, 60_000);

  it("drains the goal when the landing task file was quarantined", async () => {
    const drain = await drainAfter(
      { slug: "e2.beta", file: "alpha.txt" },
      async (runtime) => {
        fs.writeFileSync(
          runtime.store.tasks.path("e2.beta"),
          "not a task file\n",
          "utf8",
        );
        await runtime.store.sweepTasks(1);
        expect(
          (await runtime.store.listTasks()).map((t) => t.slug),
        ).not.toContain("e2.beta");
      },
    );
    expect(drain?.kind).toBe("conflict");
    expect(drain?.detail).toContain("cross-epic");
  }, 60_000);
});

describe("the parallel flag on the steward's path attribution", () => {
  it("reports no cross-epic attribution while the flag is off", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: ALIASES,
      process: FLAG_OFF,
    });
    try {
      const { runtime, alpha } = await scenario(repo, goal, {
        after: [{ slug: "e2.beta", file: "alpha.txt" }],
        conflictFiles: "alpha.txt",
        branchFile: "alpha.txt",
      });
      const result = await runSteward(runtime, 1);
      expect(result.unmerged).toContain(alpha.slug);
      expect(result.crossEpic).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});

describe("the parallel flag on the wave end's goal drain", () => {
  it("leaves the goal drain unset for a cross-epic candidate set while the flag is off", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: ALIASES,
      process: FLAG_OFF,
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
        fs.writeFileSync(path.join(worktree.path, file), "task\n", "utf8");
        repo.git(["add", "-A"], { cwd: worktree.path });
        repo.git(["commit", "-m", `${epicTask.slug} work`], {
          cwd: worktree.path,
        });
      }
      commitOnHead(repo, checkout, "alpha.txt", "head\n", "head alpha.txt");
      commitOnHead(repo, checkout, "beta.txt", "head\n", "head beta.txt");
      await parked(runtime, alpha.slug, "conflict: alpha.txt");
      await parked(runtime, beta.slug, "conflict: beta.txt");

      const state = dispatchState(runtime, [alpha.slug, beta.slug]);
      const wave = await waveEnd(
        state,
        await currentState(runtime),
        0,
        new Set(),
      );

      expect(wave).toBe("continue");
      expect(state.drain).toBeUndefined();
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});

describe("a two-repo goal", () => {
  it("drains the goal when another epic's landing in the second repo changed the conflicting paths", async () => {
    const { projects, goal } = makeWorkspace(
      2,
      [{ id: "readme", command: "test -f README.md" }],
      [],
      { process: FLAG_ON },
    );
    const app = projects[0]!;
    const sibling = projects[1]!;
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "could not settle the merge" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "steward" }), fallback: true },
      );
      const runtime = await makeRepoSetRuntime(projects, goal, {
        fake: harness,
      });
      const alpha = task("e1.alpha", { epic: "e1" });
      const ownEpic = task("e1.sibling", { epic: "e1" });
      const otherEpic = task("e2.beta", { epic: "e2" });
      for (const t of [alpha, ownEpic, otherEpic]) await writeTask(runtime, t);

      const worktree = await ensureTaskWorktree(runtime, alpha);
      fs.writeFileSync(path.join(worktree.path, "alpha.txt"), "task\n", "utf8");
      app.git(["add", "-A"], { cwd: worktree.path });
      app.git(["commit", "-m", "alpha work"], { cwd: worktree.path });
      // The primary repo's own epic lands on the path; only the second repo's
      // landing is another epic's.
      commitOnHead(
        app,
        goalCheckout(app, goal),
        "alpha.txt",
        "own epic\n",
        "factory: merge e1.sibling",
      );
      commitOnBranch(
        sibling,
        runtime.paths.integrationBranch,
        "alpha.txt",
        "other epic\n",
        "factory: merge e2.beta",
      );
      await parked(runtime, alpha.slug, "base-conflict: alpha.txt");

      const state = dispatchState(runtime, [alpha.slug]);
      await waveEnd(state, await currentState(runtime), 0, new Set());

      expect(state.drain?.kind).toBe("conflict");
      expect(state.drain?.detail).toContain("cross-epic");
    } finally {
      for (const project of projects) cleanupFlowRepo(project);
    }
  }, 90_000);

  it("skips a repo that lacks the candidate's task branch", async () => {
    const { projects, goal } = makeWorkspace(
      2,
      [{ id: "readme", command: "test -f README.md" }],
      [],
      { process: FLAG_ON },
    );
    const app = projects[0]!;
    const sibling = projects[1]!;
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const alpha = task("e1.alpha", { epic: "e1" });
      const otherEpic = task("e2.beta", { epic: "e2" });
      for (const t of [alpha, otherEpic]) await writeTask(runtime, t);
      // The branch exists in the manifest repo only. Without a merge base in
      // the sibling, its landing cannot be compared to the candidate's start.
      app.createBranch(taskBranchName(runtime, alpha.slug));
      commitOnBranch(
        sibling,
        runtime.paths.integrationBranch,
        "alpha.txt",
        "other epic\n",
        "factory: merge e2.beta",
      );
      await parked(runtime, alpha.slug, "base-conflict: alpha.txt");

      expect(
        await baseConflictsOnOtherEpicWork(
          runtime,
          await runtime.store.listTasks(),
          await currentState(runtime),
          [{ slug: alpha.slug, kind: "conflict" }],
        ),
      ).toBe(false);
    } finally {
      for (const project of projects) cleanupFlowRepo(project);
    }
  }, 90_000);
});
