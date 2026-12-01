import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { undecidedParked } from "../../src/kernel/dispatch-holds.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { type KernelRuntime } from "../../src/kernel/types.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { cause, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  outcome,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { noBound } from "../helpers/consult-bound.js";

type WorkTurn = { slug: string; step: string };

/** Every task turn in start order: implement writes its file, the verdicts accept. */
function scriptOrderedWork(harness: FakeHarness, turns: WorkTurn[]): void {
  const handler: FakeTurnHandler = (req, ctx) => {
    const { slug, step } = fakeTurnIdentity(req);
    turns.push({ slug: slug!, step: step! });
    if (step === "implement") {
      fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), `${slug}\n`, "utf8");
      ctx.writeOutcome(outcome({ summary: `${slug} implemented` }));
    } else if (step === "qa") {
      ctx.writeOutcome(
        outcome({ summary: `${slug} qa accepted`, qa: { verdict: "accept" } }),
      );
    } else {
      ctx.writeOutcome(
        outcome({ summary: `${slug} approved`, verdict: "approve" }),
      );
    }
    return fakeTurnResult(req);
  };
  for (const step of ["implement", "qa", "review"]) {
    harness.script(handler, { when: whenTurn({ step }), fallback: true });
  }
}

/** PM leaves every still-undecided park for this iteration parked, so the boundary still sees it. */
function scriptPmLeaveParks(
  harness: FakeHarness,
  runtime: KernelRuntime,
  iteration: number,
): void {
  harness.script(
    async (req, ctx) => {
      const records = await runtime.store.listRecords();
      const tasks = await runtime.store.listTasks();
      const state = derive(tasks, records, runtime.configs.process.flows);
      const slugs = undecidedParked(records, state, iteration);
      ctx.writeOutcome(
        outcome({
          summary: `stall leaves ${slugs.join(", ")} parked`,
          stallRoutes: slugs.map((slug) => ({
            slug,
            action: "leave",
            reason: "left parked: the containment park stays for the boundary",
          })),
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }), fallback: true },
  );
}

/** One task's commit on its own branch: the work a merge or a continuation carries. */
async function seedTaskCommit(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  slug: string,
): Promise<{ commit: string; tree: string }> {
  const worktree = await ensureTaskWorktree(runtime, task(slug));
  if (worktree.error) throw new Error(worktree.error);
  fs.writeFileSync(
    path.join(worktree.path, `${slug}.txt`),
    `${slug}\n`,
    "utf8",
  );
  repo.git(["add", "-A"], { cwd: worktree.path });
  repo.git(["commit", "-m", `${slug} work`], { cwd: worktree.path });
  return {
    commit: repo
      .git(["rev-parse", "HEAD"], { cwd: worktree.path })
      .stdout.trim(),
    tree: repo
      .git(["rev-parse", "HEAD^{tree}"], { cwd: worktree.path })
      .stdout.trim(),
  };
}

/** A task parked with its kept branch, so a `base:` continuation can carry it. */
async function seedParkedBranch(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  slug: string,
): Promise<void> {
  await seedTaskCommit(repo, runtime, slug);
  await runtime.store.appendRecord(
    { iteration: 1, slug, step: "park", round: 1, actor: "script" },
    { ok: true, cause: cause("empty-diff: no changes") },
  );
}

/** A containment park in the dispatch iteration, as a breached turn records it. */
async function seedContainmentPark(
  runtime: KernelRuntime,
  iteration: number,
  slug: string,
): Promise<void> {
  await runtime.store.appendRecord(
    { iteration, slug, step: "park", round: 1, actor: "script" },
    {
      ok: true,
      cause: cause("containment: goal checkout drifted"),
    },
  );
}

/** A task whose branch passed QA and review: its next action is the merge step. */
async function seedReadyMerge(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  slug: string,
): Promise<void> {
  const { commit, tree } = await seedTaskCommit(repo, runtime, slug);
  const meta = { iteration: 1, slug, round: 1 };
  await runtime.store.appendRecord(
    {
      ...meta,
      step: "implement",
      actor: "agent",
      alias: "implementer",
      model: { id: "fake" },
    },
    {
      stop: { kind: "done" },
      commit,
      tree,
      outcome: outcome({ summary: `${slug} implemented` }),
    },
  );
  await runtime.store.appendRecord(
    { ...meta, step: "checks", actor: "script" },
    { ok: true, checks: [], tree },
  );
  await runtime.store.appendRecord(
    { ...meta, step: "qa", actor: "agent", alias: "qa", model: { id: "fake" } },
    {
      stop: { kind: "done" },
      commit,
      tree,
      outcome: outcome({
        summary: `${slug} qa accepted`,
        qa: { verdict: "accept" },
      }),
    },
  );
  await runtime.store.appendRecord(
    {
      ...meta,
      step: "review",
      actor: "agent",
      alias: "reviewer",
      model: { id: "fake" },
    },
    {
      stop: { kind: "done" },
      commit,
      tree,
      outcome: outcome({ summary: `${slug} approved`, verdict: "approve" }),
    },
  );
}

/**
 * One free slot, a ready merge, a park continuation and two fresh tasks: the
 * merge and the continuation start before either fresh implement turn.
 */
async function servesMergeSideWorkBeforeFreshTurns(): Promise<void> {
  const { repo, goal } = setupFlowRepo({
    limits: {},
  });
  try {
    const harness = new FakeHarness({ id: "fake" });
    const turns: WorkTurn[] = [];
    scriptOrderedWork(harness, turns);
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    await writeTask(runtime, task("zeta-merge"));
    await writeTask(runtime, task("omega-parked"));
    await writeTask(runtime, task("zeta-cont", { base: "omega-parked" }));
    await writeTask(runtime, task("alpha-fresh"));
    await writeTask(runtime, task("beta-fresh"));
    await writeTask(runtime, task("eta-parked"));
    await seedReadyMerge(repo, runtime, "zeta-merge");
    await seedParkedBranch(repo, runtime, "omega-parked");
    await seedContainmentPark(runtime, 2, "eta-parked");
    scriptPmLeaveParks(harness, runtime, 2);
    const seeded = new Set(
      (await runtime.store.listRecords()).map((record) => record.seq),
    );
    // Iteration 2's containment park stands in for the load-time park a breached
    // turn records; it is on eta-parked, and the PM fallback must answer it.
    const result = await runDispatch(runtime, { ...noBound, iteration: 2 });
    expect(result.reason).toBe("boundary");
    expect(
      turns
        .filter((turn) => turn.step === "implement")
        .map((turn) => turn.slug),
    ).toEqual(["zeta-cont", "alpha-fresh", "beta-fresh"]);
    const records = await runtime.store.listRecords();
    const merged = records.find(
      (record) =>
        !seeded.has(record.seq) &&
        record.slug === "zeta-merge" &&
        record.step === "merge",
    );
    expect(merged).toBeDefined();
    expect(merged?.ok).toBe(true);
    const stallRoutes = records.find(
      (record) =>
        !seeded.has(record.seq) &&
        record.step === "stall-routes" &&
        record.iteration === 2,
    );
    const routes = stallRoutes?.outcome?.stallRoutes ?? [];
    expect(routes.find((route) => route.slug === "eta-parked")?.action).toBe(
      "leave",
    );
    expect(routes.every((route) => route.action === "leave")).toBe(true);
    const state = derive(
      await runtime.store.listTasks(),
      records,
      runtime.configs.process.flows,
    );
    expect(state.tasks["eta-parked"]?.status).toBe("parked");
    const continuation = records.find(
      (record) =>
        !seeded.has(record.seq) &&
        record.slug === "zeta-cont" &&
        record.step === "implement",
    );
    expect(continuation).toBeDefined();
    for (const record of records) {
      if (seeded.has(record.seq) || record.step !== "implement") continue;
      if (record.slug === "zeta-cont") continue;
      expect(record.seq).toBeGreaterThan(continuation!.seq);
    }
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("merge-first dispatch", () => {
  it(
    "serves a ready merge and a park continuation before fresh implement turns with one slot",
    servesMergeSideWorkBeforeFreshTurns,
    60_000,
  );
});
