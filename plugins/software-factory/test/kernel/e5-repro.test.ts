import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync } from "../../src/core/fs-retry.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { formatCause } from "../../src/kernel/cause.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import type { Action } from "../../src/kernel/types.js";
import { integrationHead } from "../../src/kernel/worktree.js";
import { noBound } from "../helpers/consult-bound.js";
import { causeText, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  scriptSettler,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

// One coarse gate, like the self repo's former single `package` gate: it is red
// for whichever file is present and names the reason on stdout.
const GATE =
  'if [ -e task-broken.txt ]; then echo "reason Y: task-broken.txt"; exit 1; fi; ' +
  'if [ -e base-broken.txt ]; then echo "reason X: base-broken.txt"; exit 1; fi';

const done = (summary: string, extra: Record<string, unknown> = {}) =>
  outcome({
    ending: { ending: "integrate" },
    summary,
    changeSummary: summary,
    ...extra,
  });

function runGate(cwd: string, gate = GATE): { code: number; out: string } {
  const p = Bun.spawnSync(["bash", "-c", gate], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: p.exitCode ?? -1,
    out: `${p.stdout.toString()}${p.stderr.toString()}`.trim(),
  };
}

describe("E5 inverted — inherited red is matched per failing signature", () => {
  it("fails a merge whose new failure hides behind an inherited red gate", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "package", command: GATE }],
    });
    const checkout = goalCheckout(repo, goal);
    try {
      const scope1 = await failsMergeWhoseNewFailureHidesPart1(repo, goal);
      const scope2 = await failsMergeWhoseNewFailureHidesPart2(
        repo,
        checkout,
        scope1,
      );
      await failsMergeWhoseNewFailureHidesPart3(repo, scope2);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("fails a task whose new failure hides behind an inherited red gate", async () => {
    await runDispatchScenario({
      repo: { gates: [{ id: "package", command: GATE }] },
      tasks: [task("task", { scope: ["task-broken.txt", "fix-attempt.txt"] })],
      script: (harness, ctx) => {
        ctx.repo.writeFile("base-broken.txt", "X\n");
        ctx.repo.commit("base broken for reason X");

        harness.script((req, ctx) => {
          fs.writeFileSync(
            path.join(req.cwd!, "task-broken.txt"),
            "Y\n",
            "utf8",
          );
          ctx.writeOutcome(done("feature implemented"));
          return fakeTurnResult(req);
        });
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "the task broke the package gate",
                verdict: "changes",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "stopped-task-settler" }) },
        );
        harness.script((req, ctx) => {
          fs.writeFileSync(
            path.join(req.cwd!, "fix-attempt.txt"),
            "still red\n",
          );
          ctx.writeOutcome(done("fix attempt"));
          return fakeTurnResult(req);
        });
        // Two consecutive zero-edits fail without a second checks run: the
        // same red is a deterministic red the fixes did not address.
        harness.script((req, ctx) => {
          ctx.writeOutcome(done("no change to make"));
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(done("still no change to make"));
          return fakeTurnResult(req);
        });
        scriptSettler(harness, { summary: "package red", verdict: "reject" });
        scriptStallLeave(harness, ["task"]);
      },
      prime: async (runtime) => {
        const head = await integrationHead(runtime);
        const baseRun = runGate(runtime.paths.goalCheckout);
        expect(baseRun.code).not.toBe(0);
        expect(baseRun.out).toContain("reason X");
        await runtime.store.appendRecord(
          {
            iteration: 0,
            step: "baseline",
            round: 1,
            actor: "script",
            base: head,
          },
          {
            ok: false,
            checks: [
              {
                name: "package",
                ok: false,
                summary: `exit ${baseRun.code}`,
                output: baseRun.out,
                fingerprint: "red-X",
              },
            ],
          },
        );
      },
      assert: ({ dispatch: result, records, state, repo }) => {
        expect(result.reason).toBe("boundary");
        const checks = records.filter(
          (r) => r.slug === "task" && r.step === "checks",
        );

        expect(state.tasks.task!.status).toBe("parked");
        expect(causeText(state.tasks.task!.cause)).toContain("package red");
        // Reason Y is absent from base, so the first branch check is the task's own.
        expect(checks).toHaveLength(2);
        expect(checks.every((r) => r.ok === false)).toBe(true);
        expect(checks[0]!.checks![0]!.name).toBe("package");
        expect(checks[0]!.checks![0]!.output).toContain("reason Y");
        expect(
          records.filter((r) => r.slug === "task" && r.step === "merge"),
        ).toHaveLength(0);
        expect(
          repo.git(["show", "factory/demo:task-broken.txt"], {
            allowFail: true,
          }).code,
        ).not.toBe(0);
      },
    });
  });

  it("merges a task that fixes the inherited red", async () => {
    await runDispatchScenario({
      repo: { gates: [{ id: "package", command: GATE }] },
      tasks: [task("task", { scope: ["base-broken.txt"] })],
      script: (harness, ctx) => {
        ctx.repo.writeFile("base-broken.txt", "X\n");
        ctx.repo.commit("base broken for reason X");

        harness.script((req, ctx) => {
          removeFileSync(path.join(req.cwd!, "base-broken.txt"));
          ctx.writeOutcome(done("removed the broken file"));
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(done("approved", { verdict: "approve" }));
          return fakeTurnResult(req);
        });
      },
      prime: async (runtime) => {
        const head = await integrationHead(runtime);
        const baseRun = runGate(runtime.paths.goalCheckout);
        await runtime.store.appendRecord(
          {
            iteration: 0,
            step: "baseline",
            round: 1,
            actor: "script",
            base: head,
          },
          {
            ok: false,
            checks: [
              {
                name: "package",
                ok: false,
                summary: `exit ${baseRun.code}`,
                output: baseRun.out,
                fingerprint: "red-X",
              },
            ],
          },
        );
      },
      assert: ({ dispatch: result, records, state, repo }) => {
        expect(result.reason).toBe("boundary");
        const mergeChecks = records.filter(
          (r) => r.slug === "task" && r.step === "merge-checks",
        );
        expect(state.tasks.task!.status).toBe("merged");
        expect(
          records.filter((r) => r.slug === "task" && r.step === "park"),
        ).toHaveLength(0);
        expect(mergeChecks).toHaveLength(0);
        const merges = records.filter(
          (r) => r.slug === "task" && r.step === "merge" && r.ok === true,
        );
        expect(merges).toHaveLength(1);
        expect(causeText(merges[0]!.cause)).toContain("skipped merge-checks");
        expect(
          repo.git(["show", "factory/demo:base-broken.txt"], {
            allowFail: true,
          }).code,
        ).not.toBe(0);
      },
    });
  });

  it("drives three differing red fixes and parks on the third", async () => {
    const promptsSeen: string[] = [];
    await runDispatchScenario({
      repo: { gates: [{ id: "package", command: GATE }] },
      tasks: [
        task("task", {
          scope: ["task-broken.txt", "fix-1.txt", "fix-2.txt", "fix-3.txt"],
        }),
      ],
      script: (harness, ctx) => {
        // Each turn adds a file but keeps task-broken.txt, so every red repeats.
        const turns = [
          ["task-broken.txt", "Y\n", "feature broken implemented"],
          ["fix-1.txt", "fix 1\n", "fix 1 attempt"],
          ["fix-2.txt", "fix 2\n", "fix 2 attempt"],
          ["fix-3.txt", "fix 3\n", "fix 3 attempt"],
        ] as const;
        for (const [file, text, summary] of turns) {
          harness.script((req, ctx) => {
            promptsSeen.push(promptWithFolder(req));
            fs.writeFileSync(path.join(req.cwd!, file), text, "utf8");
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary,
                changeSummary: summary,
              }),
            );
            return fakeTurnResult(req);
          });
        }
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "the task broke the package gate",
                verdict: "changes",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "stopped-task-settler" }) },
        );
        scriptSettler(harness, {
          summary:
            "the task broke the package gate and the fixes did not restore it",
          verdict: "reject",
        });
        scriptStallLeave(harness, ["task"], undefined, () => ctx.runtime);
      },
      assert: ({ dispatch: result, records, state, runtime, repo }) => {
        expect(result.reason).toBe("boundary");
        const lastCallText = runtime.prompts
          .render("gate-last-call", {})
          .trim();
        expect(state.tasks.task!.status).toBe("parked");
        expect(state.tasks.task!.cause?.kind).toBe("gates");
        expect(formatCause(state.tasks.task!.cause!)).toContain("package");

        // Verify harness was called 4 times (1 initial + 3 fixes)
        expect(promptsSeen).toHaveLength(4);

        // Fix 1 and 2 prompts do NOT have last call text
        expect(promptsSeen[1]).not.toContain(lastCallText);
        expect(promptsSeen[2]).not.toContain(lastCallText);
        // Fix 3 (last call) prompt MUST have last call text
        expect(promptsSeen[3]).toContain(lastCallText);

        // Verify checks ran 4 times and all 4 failed
        const checks = records.filter(
          (r) => r.slug === "task" && r.step === "checks",
        );
        expect(checks).toHaveLength(4);
        expect(checks.every((r) => r.ok === false)).toBe(true);

        // Branch was kept (branch exists)
        const head = repo.git(["rev-parse", "factory-task/demo/task"], {
          allowFail: true,
        });
        expect(head.code).toBe(0);
      },
    });
  });
});

async function failsMergeWhoseNewFailureHidesPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  repo.writeFile("base-broken.txt", "X\n");
  repo.commit("base broken for reason X");

  const harness = new FakeHarness({ id: "fake" });
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "feature.txt"), "feature\n", "utf8");
    ctx.writeOutcome(done("feature implemented"));
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(done("approved", { verdict: "approve" }));
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "fix.txt"), "fix\n", "utf8");
    ctx.writeOutcome(done("gate fix attempt"));
    return fakeTurnResult(req);
  });

  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const head = await integrationHead(runtime);
  const baseRun = runGate(runtime.paths.goalCheckout, GATE);
  expect(baseRun.code).not.toBe(0);
  expect(baseRun.out).toContain("reason X");

  return { harness, runtime, head, baseRun };
}

async function failsMergeWhoseNewFailureHidesPart2(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  checkout: string,
  scope: Awaited<ReturnType<typeof failsMergeWhoseNewFailureHidesPart1>>,
) {
  const { runtime, head, baseRun } = scope;
  await runtime.store.appendRecord(
    {
      iteration: 0,
      step: "baseline",
      round: 1,
      actor: "script",
      base: head,
    },
    {
      ok: false,
      checks: [
        {
          name: "package",
          ok: false,
          summary: "exit 1",
          output: baseRun.out,
          fingerprint: "red-X",
        },
      ],
    },
  );
  const file = task("task", { scope: ["feature.txt", "fix.txt"] });
  await writeTask(runtime, file);
  const drive = async (action: Action): Promise<void> => {
    const before = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    await executeTaskAction(runtime, file, action, 1, before.tasks[file.slug]!);
  };
  await drive({ kind: "step", slug: "task", step: "implement", round: 1 });
  await drive({ kind: "step", slug: "task", step: "review", round: 1 });
  // A concurrent landing adds the new failure after the branch checks ran
  // green on the inherited red alone: the merged tree differs, so the
  // merge gates run and see reason Y hiding behind the red gate.
  fs.writeFileSync(path.join(checkout, "task-broken.txt"), "Y\n", "utf8");
  repo.git(["add", "task-broken.txt"], { cwd: checkout });
  repo.git(["commit", "-m", "concurrent breakage"], { cwd: checkout });

  return { ...scope, drive };
}

async function failsMergeWhoseNewFailureHidesPart3(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  scope: Awaited<ReturnType<typeof failsMergeWhoseNewFailureHidesPart2>>,
) {
  const { drive, harness, runtime } = scope;
  await drive({ kind: "merge", slug: "task" });
  await drive({ kind: "step", slug: "task", step: "implement", round: 1 });
  await drive({ kind: "merge", slug: "task" });
  // The gate fix is spent; the settler leaves the red merged result to the steward.
  scriptSettler(harness, {
    summary: "the merged result is red; the steward owns the repair",
    verdict: "reject",
  });
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "steward found no repair" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "steward" }) },
  );
  scriptStallLeave(harness, ["task"], undefined, runtime);
  const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
  expect(result.reason).toBe("boundary");

  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  const merges = records.filter((r) => r.slug === "task" && r.step === "merge");
  const mergeChecks = records.filter(
    (r) => r.slug === "task" && r.step === "merge-checks",
  );

  expect(state.tasks.task!.status).toBe("parked");
  expect(state.tasks.task!.cause?.kind).toBe("gates");
  expect(formatCause(state.tasks.task!.cause!)).toContain("package");
  expect(merges.map((r) => r.ok)).toEqual([false, false]);
  expect(mergeChecks.map((r) => r.ok)).toEqual([false, false]);
  expect(mergeChecks[0]!.checks![0]!.output).toContain("reason Y");
  expect(harness.calls.length).toBe(6);
  expect(
    repo.git(["show", "factory/demo:feature.txt"], { allowFail: true }).code,
  ).not.toBe(0);
}
