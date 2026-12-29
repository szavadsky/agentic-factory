import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { shellQuote } from "../../src/core/shell-quote.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { driveAction } from "./drive-action.js";
import { causeText, task } from "./helpers.js";
import {
  cleanupProbe,
  flakyCommand,
  type GateProbe,
  makeGateProbe,
  runs,
} from "./multirepo-landing-helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

function greenCommand(probe: GateProbe): string {
  return `echo run >> ${shellQuote(probe.count)}`;
}

describe("merge-check skip", () => {
  it("skips merge-checks when the merged tree equals the checked tree", async () => {
    const probe = makeGateProbe("factory-merge-skip-");
    try {
      await runDispatchScenario({
        repo: { gates: [{ id: "green", command: greenCommand(probe) }] },
        tasks: [task("task", { scope: ["task.txt"] })],
        script: (harness) => {
          harness.script((req, ctx) => {
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "v1",
                changeSummary: "add task.txt",
              }),
            );
            return fakeTurnResult(req);
          });
          harness.script((req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "approved",
                verdict: "approve",
                changeSummary: "ok",
              }),
            );
            return fakeTurnResult(req);
          });
        },
        assert: ({ dispatch, records, state, repo }) => {
          expect(dispatch.reason).toBe("boundary");
          expect(state.tasks.task!.status).toBe("merged");

          // No gate run on the merged tree: only the task-checks run happened.
          expect(runs(probe)).toBe(1);
          expect(
            records.filter(
              (r) => r.slug === "task" && r.step === "merge-checks",
            ),
          ).toHaveLength(0);

          const merge = records.find(
            (r) => r.slug === "task" && r.step === "merge" && r.ok === true,
          );
          expect(merge).toBeDefined();
          expect(causeText(merge!.cause)).toContain("skipped merge-checks");
          expect(causeText(merge!.cause)).toContain(
            "merged tree equals checked tree",
          );
          expect(merge!.checks).toHaveLength(1);
          expect(merge!.checks![0]!.ok).toBe(true);

          // Tree equality, not commit: the squash commit differs from the tip.
          const checks = records.find(
            (r) => r.slug === "task" && r.step === "checks",
          );
          const checkedTree = checks?.tree;
          expect(checkedTree).toBeDefined();

          const tip = repo
            .git(["rev-parse", "factory-task/demo/task"])
            .stdout.trim();
          expect(merge!.commit).toBeDefined();
          expect(merge!.commit).not.toBe(tip);
          const tipTree = repo
            .git(["rev-parse", `${tip}^{tree}`])
            .stdout.trim();
          const mergeTree = repo
            .git(["rev-parse", `${merge!.commit}^{tree}`])
            .stdout.trim();
          expect(tipTree).toBe(checkedTree!);
          expect(mergeTree).toBe(checkedTree!);
          expect(causeText(merge!.cause)).toContain(checkedTree!);
        },
      });
    } finally {
      cleanupProbe(probe);
    }
  });

  it("runs merge-checks when the merged tree differs", async () => {
    const probe = makeGateProbe("factory-merge-skip-");
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "green", command: greenCommand(probe) }],
    });
    const checkout = goalCheckout(repo, goal);
    try {
      const scope1 = await runsMergeChecksWhenMergedTreePart1(
        repo,
        goal,
        checkout,
      );
      await runsMergeChecksWhenMergedTreePart2(repo, probe, scope1);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  });

  it("counts a gate-flake re-run as the checked tree result", async () => {
    const green = makeGateProbe("factory-merge-skip-");
    const flaky = makeGateProbe("factory-merge-skip-");
    try {
      await runDispatchScenario({
        repo: {
          gates: [
            { id: "green", command: greenCommand(green) },
            { id: "flaky", command: flakyCommand(flaky) },
          ],
        },
        tasks: [task("task", { scope: ["task.txt"] })],
        script: (harness) => {
          harness.script((req, ctx) => {
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "v1",
                changeSummary: "add task.txt",
              }),
            );
            return fakeTurnResult(req);
          });
          harness.script((req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "approved",
                verdict: "approve",
                changeSummary: "ok",
              }),
            );
            return fakeTurnResult(req);
          });
        },
        assert: ({ dispatch, records, state }) => {
          expect(dispatch.reason).toBe("boundary");
          expect(state.tasks.task!.status).toBe("merged");

          const checks = records.filter(
            (r) => r.slug === "task" && r.step === "checks",
          );
          expect(checks).toHaveLength(1);
          expect(checks[0]!.ok).toBe(true);
          expect(
            records.filter((r) => r.slug === "task" && r.step === "gate-flake"),
          ).toHaveLength(1);

          // The flake re-run closed the tree green, so the merge skips its gates:
          // flaky ran checks + re-run, green ran checks, neither ran at merge.
          expect(runs(flaky)).toBe(2);
          expect(runs(green)).toBe(1);
          expect(
            records.filter(
              (r) => r.slug === "task" && r.step === "merge-checks",
            ),
          ).toHaveLength(0);

          const merge = records.find(
            (r) => r.slug === "task" && r.step === "merge" && r.ok === true,
          );
          expect(causeText(merge?.cause)).toContain("skipped merge-checks");
        },
      });
    } finally {
      cleanupProbe(green);
      cleanupProbe(flaky);
    }
  });
});

async function runsMergeChecksWhenMergedTreePart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
  checkout: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "feature.txt"), "feature\n", "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "feature implemented",
        changeSummary: "add feature",
      }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "approved",
        verdict: "approve",
        changeSummary: "ok",
      }),
    );
    return fakeTurnResult(req);
  });

  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const file = task("task", { scope: ["feature.txt"] });
  await writeTask(runtime, file);
  await driveAction(runtime, file, {
    kind: "step",
    slug: "task",
    step: "implement",
    round: 1,
  });
  // No separate checks step: the implement turn already gated its tree.
  await driveAction(runtime, file, {
    kind: "step",
    slug: "task",
    step: "review",
    round: 1,
  });

  // A concurrent landing moves the head: the squash tree now differs.
  fs.writeFileSync(path.join(checkout, "other.txt"), "other\n", "utf8");
  repo.git(["add", "other.txt"], { cwd: checkout });
  repo.git(["commit", "-m", "concurrent landing"], { cwd: checkout });

  await driveAction(runtime, file, { kind: "merge", slug: "task" });

  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.task!.status).toBe("merged");

  return { records };
}

async function runsMergeChecksWhenMergedTreePart2(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  probe: GateProbe,
  scope: Awaited<ReturnType<typeof runsMergeChecksWhenMergedTreePart1>>,
) {
  const { records } = scope;
  const mergeChecks = records.filter(
    (r) => r.slug === "task" && r.step === "merge-checks",
  );
  expect(mergeChecks).toHaveLength(1);
  expect(mergeChecks[0]!.ok).toBe(true);
  expect(runs(probe)).toBe(2);

  const merge = records.find(
    (r) => r.slug === "task" && r.step === "merge" && r.ok === true,
  );
  expect(merge).toBeDefined();
  expect(merge!.cause ?? "").not.toContain("skipped merge-checks");

  const checks = records.find((r) => r.slug === "task" && r.step === "checks");
  const mergeTree = repo
    .git(["rev-parse", `${merge!.commit}^{tree}`])
    .stdout.trim();
  expect(checks?.tree).toBeDefined();
  expect(mergeTree).not.toBe(checks!.tree);
}
