/**
 * PM turn scope routing outcomes: mixed stalls still require park decisions, a
 * required amendment and eligible fold persist together, and unrelated
 * derivation, new derived tasks, or a fold into running work are rejected and
 * rolled back in either mode.
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { FOLD_VALIDITY_ASK } from "../../src/kernel/pm/concern-fold.js";
import { runStallPm } from "../../src/kernel/pm.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import type { KernelRuntime, TaskFile } from "../../src/kernel/types.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  CONCERN_ID,
  CONCERN_TEXT,
  pmRefusal,
  recordConcern,
} from "./concern-fixtures.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import { cause, task } from "./helpers.js";
import { whenTurn, writeTask } from "./s2-helpers.js";
import { makeTestEnv, outcome } from "./test-env.js";

function taskPath(runtime: KernelRuntime, slug: string): string {
  return path.join(runtime.store.tasksDir, `${slug}.md`);
}

function readTask(runtime: KernelRuntime, slug: string): TaskFile {
  return parseTaskFile(fs.readFileSync(taskPath(runtime, slug), "utf8"), slug);
}

function writeTaskFile(
  runtime: KernelRuntime,
  slug: string,
  patch: Partial<TaskFile>,
): void {
  const current = readTask(runtime, slug);
  fs.writeFileSync(
    taskPath(runtime, slug),
    renderTaskFile({ ...current, ...patch }),
    "utf8",
  );
}

/** Folds the listed concern into a task, preserving its existing brief. */
function foldConcern(runtime: KernelRuntime, slug: string): void {
  const current = readTask(runtime, slug);
  writeTaskFile(runtime, slug, {
    concerns: [...(current.concerns ?? []), CONCERN_ID],
    body: `${current.body}\n\nFolded ${CONCERN_ID}: ${CONCERN_TEXT}. ${FOLD_VALIDITY_ASK}.`,
  });
}

/** Re-derives a task's title and brief while folding, which a fold may not. */
function rederiveFold(runtime: KernelRuntime, slug: string): void {
  const current = readTask(runtime, slug);
  writeTaskFile(runtime, slug, {
    title: `Re-derived ${slug}`,
    concerns: [CONCERN_ID],
    body: `${current.body.replace(`Do ${slug}.`, `Re-derived ${slug}.`)}\n\nFolded ${CONCERN_ID}: ${CONCERN_TEXT}. ${FOLD_VALIDITY_ASK}.`,
  });
}

/** Amends a parked task in place: bumps revision and extends the brief. */
function amendTask(runtime: KernelRuntime, slug: string): void {
  const current = readTask(runtime, slug);
  writeTaskFile(runtime, slug, {
    revision: current.revision + 1,
    body: `${current.body}\n\nKeep the kept branch and finish the retry.`,
  });
}

/** Lightweight stall fixture with an eligible pending task delta for a valid fold. */
async function scopeFixture() {
  const root = makeTmp("factory-pm-turn-scope-");
  const harness = withKernelRoleFallbacks(new FakeHarness({ id: "fake" }));
  const runtime = makeTestEnv(root, {
    fake: harness,
    aliases: { pm: { harness: "fake", model: "fake-pm" } },
  });
  await runtime.store.ensureLayout();
  fs.mkdirSync(runtime.store.goalDir, { recursive: true });
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "plan.md"),
    "# Plan\n\nDo the work.\n",
    "utf8",
  );
  await writeTask(
    runtime,
    task("alpha", {
      scope: ["alpha.txt"],
      body: "Do alpha.\nDone when: alpha works.",
    }),
  );
  await writeTask(
    runtime,
    task("gamma", {
      scope: ["gamma.txt"],
      body: "Do gamma.\nDone when: gamma works.",
    }),
  );
  await writeTask(
    runtime,
    task("delta", {
      scope: ["delta.txt"],
      body: "Do delta.\nDone when: delta works.",
    }),
  );
  await runtime.store.appendRecord(
    scriptMeta(1, "park", { slug: "alpha", round: 1 }),
    { ok: true, cause: cause("blocked: alpha stuck") },
  );
  await recordConcern(runtime, "alpha");
  const gitRepo = createTmpRepo();
  runtime.paths.repoRoot = gitRepo.dir;
  runtime.paths.integrationBranch = "HEAD";
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
  );
  return { runtime, harness, state };
}

describe("mixed stall routing", () => {
  it("still requires a park decision when the turn judges a concern, and rolls back an omitted route", async () => {
    const { runtime, harness, state } = await scopeFixture();
    let calls = 0;
    harness.script(
      (req, ctx) => {
        calls += 1;
        if (calls === 1) {
          foldConcern(runtime, "gamma");
          ctx.writeOutcome(outcome({ summary: "judged the concern only" }));
        } else {
          expect(readTask(runtime, "gamma").concerns ?? []).toEqual([]);
          foldConcern(runtime, "gamma");
          ctx.writeOutcome(
            outcome({
              summary: "judged the concern and left alpha",
              stallRoutes: [
                { slug: "alpha", action: "leave", reason: "needs a ruling" },
              ],
            }),
          );
        }
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "pm" }), fallback: true },
    );
    const result = await runStallPm(runtime, {
      iteration: 1,
      state,
      slugs: ["alpha"],
      cwd: runtime.paths.goalCheckout,
    });
    expect(calls).toBe(2);
    expect(result).toEqual({ continued: [], left: ["alpha"] });
    expect(readTask(runtime, "gamma").concerns).toEqual([CONCERN_ID]);
    const detail = await pmRefusal(runtime, "lists no stallRoutes");
    expect(detail).toContain("alpha");
    expect(detail).toContain("restored: tasks/gamma.md");
  }, 300_000);
});

describe("fold scope rollback", () => {
  it("rejects a running fold, unrelated derivation and a new task in a concern-only turn, then accepts the valid fold", async () => {
    const { runtime, harness, state } = await scopeFixture();
    const gammaPath = taskPath(runtime, "gamma");
    const deltaPath = taskPath(runtime, "delta");
    const gammaBefore = fs.readFileSync(gammaPath, "utf8");
    const deltaBefore = fs.readFileSync(deltaPath, "utf8");
    let calls = 0;
    harness.script(
      (req, ctx) => {
        calls += 1;
        if (calls === 1) {
          foldConcern(runtime, "gamma");
          rederiveFold(runtime, "delta");
          fs.writeFileSync(
            taskPath(runtime, "beta"),
            renderTaskFile(task("beta", { source: "plan: milestone" })),
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: "judged with derivation" }));
        } else {
          expect(fs.readFileSync(gammaPath, "utf8")).toBe(gammaBefore);
          expect(fs.readFileSync(deltaPath, "utf8")).toBe(deltaBefore);
          expect(fs.existsSync(taskPath(runtime, "beta"))).toBe(false);
          foldConcern(runtime, "delta");
          ctx.writeOutcome(outcome({ summary: "folded into delta" }));
        }
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "pm" }), fallback: true },
    );
    const result = await runStallPm(runtime, {
      iteration: 1,
      state,
      slugs: [],
      cwd: runtime.paths.goalCheckout,
      running: new Set(["gamma"]),
    });
    expect(calls).toBe(2);
    expect(result).toEqual({ continued: [], left: [] });
    expect(readTask(runtime, "gamma").concerns ?? []).toEqual([]);
    expect(readTask(runtime, "delta").concerns).toEqual([CONCERN_ID]);
    expect(readTask(runtime, "delta").title).toBe("delta");
    expect(readTask(runtime, "delta").body).toContain("Do delta.");
    const detail = await pmRefusal(runtime, "[pm/fold-pending]");
    expect(detail).toContain("gamma");
    expect(detail).toContain("is running");
    expect(detail).toContain("[pm/fold-only]");
    expect(detail).toContain("body");
    expect(detail).toContain("title");
    expect(detail).toContain(
      'new task "beta" has no provenance concern: 1; a concerns turn creates tasks only as a listed concern\'s follow-up with source concern: 1',
    );
    expect(detail).not.toContain(
      "a stall turn creates tasks only with source stall: 1",
    );
    expect(detail).toContain(
      "restored: tasks/beta.md, tasks/delta.md, tasks/gamma.md",
    );
  }, 300_000);

  it("rejects a running fold, unrelated derivation and a new task in a mixed stall, rolling back the amendment too, then persists the amendment and eligible fold together", async () => {
    const { runtime, harness, state } = await scopeFixture();
    const alphaPath = taskPath(runtime, "alpha");
    const gammaPath = taskPath(runtime, "gamma");
    const deltaPath = taskPath(runtime, "delta");
    const alphaBefore = fs.readFileSync(alphaPath, "utf8");
    const gammaBefore = fs.readFileSync(gammaPath, "utf8");
    const deltaBefore = fs.readFileSync(deltaPath, "utf8");
    let calls = 0;
    const routeAmend = {
      slug: "alpha",
      action: "amend" as const,
      reason: "retry the park with the kept branch",
    };
    harness.script(
      (req, ctx) => {
        calls += 1;
        if (calls === 1) {
          amendTask(runtime, "alpha");
          foldConcern(runtime, "gamma");
          rederiveFold(runtime, "delta");
          fs.writeFileSync(
            taskPath(runtime, "beta"),
            renderTaskFile(task("beta", { source: "plan: milestone" })),
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              summary: "amended and derived",
              stallRoutes: [routeAmend],
            }),
          );
        } else {
          expect(fs.readFileSync(alphaPath, "utf8")).toBe(alphaBefore);
          expect(fs.readFileSync(gammaPath, "utf8")).toBe(gammaBefore);
          expect(fs.readFileSync(deltaPath, "utf8")).toBe(deltaBefore);
          expect(fs.existsSync(taskPath(runtime, "beta"))).toBe(false);
          amendTask(runtime, "alpha");
          foldConcern(runtime, "delta");
          ctx.writeOutcome(
            outcome({
              summary: "amended alpha and folded into delta",
              stallRoutes: [routeAmend],
            }),
          );
        }
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "pm" }), fallback: true },
    );
    const result = await runStallPm(runtime, {
      iteration: 1,
      state,
      slugs: ["alpha"],
      cwd: runtime.paths.goalCheckout,
      running: new Set(["gamma"]),
    });
    expect(calls).toBe(2);
    expect(result).toEqual({ continued: ["alpha"], left: [] });
    const alpha = readTask(runtime, "alpha");
    expect(alpha.revision).toBe(1);
    expect(alpha.body).toContain("Keep the kept branch and finish the retry.");
    expect(readTask(runtime, "gamma").concerns ?? []).toEqual([]);
    expect(readTask(runtime, "delta").concerns).toEqual([CONCERN_ID]);
    expect(readTask(runtime, "delta").title).toBe("delta");
    expect(readTask(runtime, "delta").body).toContain("Do delta.");
    expect(fs.existsSync(taskPath(runtime, "beta"))).toBe(false);
    const records = await runtime.store.listRecords();
    expect(
      records.some((record) => record.step === "stall-routes" && record.ok),
    ).toBe(true);
    const detail = await pmRefusal(runtime, "[pm/fold-pending]");
    expect(detail).toContain("is running");
    expect(detail).toContain("[pm/fold-only]");
    expect(detail).toContain("body");
    expect(detail).toContain("title");
    expect(detail).toContain(
      'new task "beta" has no provenance stall: 1; a stall turn creates tasks only with source stall: 1',
    );
    expect(detail).toContain(
      "restored: tasks/alpha.md, tasks/beta.md, tasks/delta.md, tasks/gamma.md",
    );
  }, 300_000);
});
