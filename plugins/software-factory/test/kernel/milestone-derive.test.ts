import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { derive as deriveState } from "../../src/kernel/derive.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { PLAN_RETURN_STEP } from "../../src/kernel/plan-review.js";
import { parseTaskFile } from "../../src/kernel/tasks.js";
import { milestoneFindings } from "../../src/kernel/task-milestones.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { simpleTask } from "./e2e-helpers.js";
import { ALIASES } from "./plan-review-fixtures.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const ALIASES_WITH_PACK = {
  ...ALIASES,
  digest: { harness: "fake", model: "fake-digest" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

const MILESTONE_PLAN = [
  "# Plan",
  "",
  "## m1-shape — Plan shape",
  "",
  "- done: alpha and beta exist.",
  "- direction: two small files.",
  "",
].join("\n");

/** A task file with extra frontmatter lines placed before the closing fence. */
function taskWith(slug: string, extra: string[]): string {
  const text = simpleTask(slug, `${slug}.txt`);
  return text.replace("source: plan\n", `source: plan\n${extra.join("\n")}\n`);
}

function taskPath(runtime: KernelRuntime, slug: string): string {
  return path.join(runtime.store.tasksDir, `${slug}.md`);
}

function readTask(runtime: KernelRuntime, slug: string) {
  return parseTaskFile(
    fs.readFileSync(taskPath(runtime, slug), "utf8"),
    slug,
    runtime.configs.process.taskTypes,
  );
}

async function rejections(runtime: KernelRuntime): Promise<string[]> {
  return (await runtime.store.listRecords())
    .filter((rec) => rec.step === "pm-validate" && rec.ok === false)
    .map((rec) => JSON.stringify(rec));
}

function planScript(harness: FakeHarness, planPath: string, text: string) {
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(planPath, text);
      ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
}

/** One boundary whose PM writes what `files(call)` returns, call counted from 1. */
async function derive(
  plan: string,
  files: (call: number) => Record<string, string>,
) {
  const { repo, goal } = setupFlowRepo({ aliases: ALIASES_WITH_PACK });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  planScript(harness, path.join(runtime.store.goalDir, "plan.md"), plan);
  let calls = 0;
  harness.script(
    (req, ctx) => {
      calls += 1;
      for (const [slug, text] of Object.entries(files(calls))) {
        fs.writeFileSync(taskPath(runtime, slug), text);
      }
      ctx.writeOutcome(outcome({ summary: "filed" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }), fallback: true },
  );
  const result = await runBoundary(runtime, { relaunch: false });
  return { repo, runtime, harness, result, pmCalls: () => calls };
}

describe("a milestone-only plan", () => {
  it("derives PM-authored tasks keyed by milestone", async () => {
    const run = await derive(MILESTONE_PLAN, () => ({
      "m1-alpha": taskWith("m1-alpha", ["milestone: m1-shape"]),
      "m1-beta": taskWith("m1-beta", ["milestone: m1-shape"]),
    }));
    try {
      expect(run.result.decision).toBe("continue");
      expect(run.pmCalls()).toBe(1);
      expect(readTask(run.runtime, "m1-alpha").milestone).toBe("m1-shape");
      expect(readTask(run.runtime, "m1-beta").milestone).toBe("m1-shape");
      expect(await rejections(run.runtime)).toEqual([]);
    } finally {
      cleanupFlowRepo(run.repo);
    }
  });

  it("refuses a task whose milestone is in no plan section, then accepts the fix", async () => {
    const run = await derive(MILESTONE_PLAN, (call) => ({
      "m1-alpha": taskWith("m1-alpha", [
        `milestone: ${call === 1 ? "m9-ghost" : "m1-shape"}`,
      ]),
    }));
    try {
      expect(run.pmCalls()).toBe(2);
      const failed = await rejections(run.runtime);
      expect(failed).toHaveLength(1);
      expect(failed[0]).toContain('milestone \\"m9-ghost\\" is no milestone');
      expect(readTask(run.runtime, "m1-alpha").milestone).toBe("m1-shape");
    } finally {
      cleanupFlowRepo(run.repo);
    }
  });

  it("keeps a task file with no milestone valid beside a milestone section", async () => {
    const run = await derive(
      `${MILESTONE_PLAN}\n- loose — Loose bullet.\n`,
      () => ({
        loose: simpleTask("loose", "loose.txt"),
      }),
    );
    try {
      expect(run.pmCalls()).toBe(1);
      expect(readTask(run.runtime, "loose").milestone).toBeUndefined();
    } finally {
      cleanupFlowRepo(run.repo);
    }
  });
});

describe("an ordered milestone plan", () => {
  const ORDER_PLAN = [
    "# Plan",
    "",
    "## m1-core — Core",
    "",
    "- done: the core files exist.",
    "",
    "## m2-extend — Extend the core",
    "",
    "- done: the extension exists.",
    "- after: m1-core",
    "",
    "## m3-docs — Docs",
    "",
    "- done: docs exist.",
    "",
  ].join("\n");

  const inMilestone = (slug: string, milestone: string, deps: string[] = []) =>
    taskWith(slug, [`milestone: ${milestone}`]).replace(
      "deps: []",
      `deps: [${deps.join(", ")}]`,
    );

  it("derives tasks depending on specific predecessors, the unordered milestone ready at once", async () => {
    const run = await derive(ORDER_PLAN, () => ({
      "core-a": inMilestone("core-a", "m1-core"),
      "core-b": inMilestone("core-b", "m1-core"),
      "extend-a": inMilestone("extend-a", "m2-extend", ["core-a"]),
      "docs-a": inMilestone("docs-a", "m3-docs"),
    }));
    try {
      expect(run.pmCalls()).toBe(1);
      expect(await rejections(run.runtime)).toEqual([]);
      expect(readTask(run.runtime, "extend-a").deps).toEqual(["core-a"]);
      expect(readTask(run.runtime, "docs-a").deps).toEqual([]);
      expect(readTask(run.runtime, "core-b").deps).toEqual([]);
      const state = deriveState(
        ["core-a", "core-b", "extend-a", "docs-a"].map((slug) =>
          readTask(run.runtime, slug),
        ),
        await run.runtime.store.listRecords(),
        run.runtime.configs.process.flows,
      );
      expect(state.tasks["docs-a"]?.status).toBe("ready");
      expect(state.tasks["core-b"]?.status).toBe("ready");
      expect(state.tasks["extend-a"]?.status).toBe("pending");
    } finally {
      cleanupFlowRepo(run.repo);
    }
  });

  it("refuses a task dep against the milestone order, then accepts the fix", async () => {
    const run = await derive(ORDER_PLAN, (call) => ({
      "core-a": inMilestone(
        "core-a",
        "m1-core",
        call === 1 ? ["extend-a"] : [],
      ),
      "extend-a": inMilestone("extend-a", "m2-extend"),
    }));
    try {
      expect(run.pmCalls()).toBe(2);
      const failed = await rejections(run.runtime);
      expect(failed).toHaveLength(1);
      expect(failed[0]).toContain('depends on \\"extend-a\\"');
      expect(failed[0]).toContain("orders after");
      expect(readTask(run.runtime, "core-a").deps).toEqual([]);
    } finally {
      cleanupFlowRepo(run.repo);
    }
  });

  it("judges a dep against this plan's order only when the dep task is in this plan", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES_WITH_PACK });
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
    try {
      fs.writeFileSync(path.join(runtime.store.goalDir, "plan.md"), ORDER_PLAN);
      fs.mkdirSync(path.join(runtime.store.goalDir, "epics"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "epics", "e1.md"),
        "# Epic\n\n## m2-extend — Epic extension\n\n- done: it exists.\n",
      );
      const load = (slug: string, extra: string[], deps: string[] = []) =>
        parseTaskFile(
          taskWith(slug, extra).replace(
            "deps: []",
            `deps: [${deps.join(", ")}]`,
          ),
          slug,
          runtime.configs.process.taskTypes,
        );
      // "m2-extend" collides with this plan's slug but belongs to epic "e1".
      const foreign = load("ext-e1", ["milestone: m2-extend", "epic: e1"]);
      const local = load("ext-a", ["milestone: m2-extend"]);
      const mainTask = (dep: string) =>
        load("core-a", ["milestone: m1-core"], [dep]);
      const status = new Map();
      expect(
        await milestoneFindings(runtime, [mainTask("ext-e1"), foreign], status),
      ).toEqual([]);
      const reversed = await milestoneFindings(
        runtime,
        [mainTask("ext-a"), local],
        status,
      );
      expect(reversed).toHaveLength(1);
      expect(reversed[0]).toContain("orders after");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("an exploration chain milestone", () => {
  const CHAIN_PLAN = [
    "# Plan",
    "",
    "## m1-pick — Pick an approach",
    "",
    "- done: the best approach is built.",
    "- limits: return if every approach fails the load test — no approach fits the load budget.",
    "",
    "- poc-a — Approach A.",
    "- poc-b — Approach B.",
    "- poc-c — Approach C.",
    "- build — Build the best approach or a synthesis.",
    "  - deps: poc-a, poc-b, poc-c",
    "",
  ].join("\n");

  it("derives the three pocs and the implement task depending on them", async () => {
    const pocs = ["poc-a", "poc-b", "poc-c"];
    const run = await derive(CHAIN_PLAN, () => ({
      ...Object.fromEntries(
        pocs.map((slug) => [
          slug,
          simpleTask(slug, `${slug}.txt`)
            .replace("kind: task\nflow: implement-review", "type: poc")
            .replace("source: plan\n", "source: plan\nmilestone: m1-pick\n"),
        ]),
      ),
      build: taskWith("build", ["milestone: m1-pick"]).replace(
        "deps: []",
        `deps: [${pocs.join(", ")}]`,
      ),
    }));
    try {
      expect(run.pmCalls()).toBe(1);
      expect(await rejections(run.runtime)).toEqual([]);
      for (const slug of pocs) {
        expect(readTask(run.runtime, slug).kind).toBe("spike");
      }
      expect(readTask(run.runtime, "build").deps).toEqual(pocs);
    } finally {
      cleanupFlowRepo(run.repo);
    }
  });
});

describe("a pending task's bullet edited", () => {
  const PLAN = "# Plan\n\n- alpha — Create alpha.\n  - order: at once.\n";

  /** Derives `alpha`, then runs a second boundary whose PM rewrites it per `rewrite(call)`. */
  async function reDerive(rewrite: (call: number) => string) {
    let second = false;
    let secondCalls = 0;
    const run = await derive(PLAN, () => {
      if (!second) return { alpha: simpleTask("alpha", "alpha.txt") };
      secondCalls += 1;
      return { alpha: rewrite(secondCalls) };
    });
    const { runtime, harness } = run;
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "holds",
            planCheck: { verdict: "progress", evidence: [], followUps: [] },
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: PLAN_CHECK_STEP }) },
    );
    harness.script(
      (req, ctx) => {
        const planPath = path.join(runtime.store.goalDir, "plan.md");
        fs.writeFileSync(
          planPath,
          fs.readFileSync(planPath, "utf8").replace("at once", "after beta"),
        );
        ctx.writeOutcome(outcome({ summary: "edited", decision: "continue" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "architect" }) },
    );
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "answered the finding",
            planReviewMarks: [{ finding: 1, mark: "helpful" }],
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: PLAN_RETURN_STEP }) },
    );
    second = true;
    const result = await runBoundary(runtime, { relaunch: false });
    return { ...run, second: result, secondCalls: () => secondCalls };
  }

  it("is amended in place with a revision bump", async () => {
    const run = await reDerive(() =>
      taskWith("alpha", ["revision: 1"]).replace(
        "Create alpha.txt.",
        "Create alpha.txt after beta.",
      ),
    );
    try {
      expect(run.second.decision).toBe("continue");
      expect(run.secondCalls()).toBe(1);
      expect(readTask(run.runtime, "alpha").revision).toBe(1);
      expect(await rejections(run.runtime)).toEqual([]);
    } finally {
      cleanupFlowRepo(run.repo);
    }
  });
});
