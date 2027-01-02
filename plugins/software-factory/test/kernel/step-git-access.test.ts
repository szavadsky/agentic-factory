import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { commitAll } from "../../src/core/git/commit.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { recoverLaunch } from "../../src/kernel/recovery.js";
import { ensureTaskWorktree, headTreePair } from "../../src/kernel/worktree.js";
import { recordStart, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { delivers, outcome } from "./test-env.js";

function gitCommitLocal(cwd: string, file: string, content: string): void {
  fs.writeFileSync(path.join(cwd, file), content, "utf8");
  const add = Bun.spawnSync(["git", "add", file], { cwd });
  if (add.exitCode !== 0) throw new Error(`git add failed: ${add.stderr}`);
  const commit = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Reviewer",
      "-c",
      "user.email=reviewer@example.com",
      "commit",
      "-m",
      `local commit ${file}`,
    ],
    { cwd },
  );
  if (commit.exitCode !== 0)
    throw new Error(`git commit failed: ${commit.stderr}`);
}

describe("step git access (read-only restoration and QA read-write)", () => {
  it("drops edits, untracked files, and local commits after a successful read-only review", async () => {
    await runDispatchScenario({
      tasks: [task("ro-ok", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "kept\n", "utf8");
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "implemented",
                changeSummary: "add task.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "ro-ok", step: "implement" }) },
        );
        harness.script(
          delivers({ summary: "accepted", qa: { verdict: "accept" } }),
          { when: whenTurn({ slug: "ro-ok", step: "qa" }) },
        );
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(
              path.join(req.cwd!, "task.txt"),
              "mutated-by-review\n",
              "utf8",
            );
            gitCommitLocal(req.cwd!, "committed-by-review.txt", "stray\n");
            fs.writeFileSync(
              path.join(req.cwd!, "untracked-by-review.txt"),
              "scratch\n",
              "utf8",
            );
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "approved",
                verdict: "approve",
                changeSummary: "add task.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "ro-ok", step: "review" }) },
        );
      },
      assert: ({ records, state, checkout }) => {
        expect(state.tasks["ro-ok"]!.status).toBe("merged");
        const own = records.filter((r) => r.slug === "ro-ok");
        const review = own.find((r) => r.step === "review")!;
        expect(review.startCommit).toBeDefined();
        expect(review.commit).toBe(review.startCommit);
        expect(review.tree).toBe(review.startTree);
        expect(
          own.filter((r) => r.step === "stopped-task-settler"),
        ).toHaveLength(0);
        expect(fs.readFileSync(path.join(checkout, "task.txt"), "utf8")).toBe(
          "kept\n",
        );
        expect(
          fs.existsSync(path.join(checkout, "committed-by-review.txt")),
        ).toBe(false);
        expect(
          fs.existsSync(path.join(checkout, "untracked-by-review.txt")),
        ).toBe(false);
      },
    });
  });

  it("restores a read-only review worktree on failure and timeout", async () => {
    for (const stopCause of ["crash", "timeout"] as const) {
      let reviewCwd: string | undefined;
      await runDispatchScenario({
        tasks: [task("ro-fail", { scope: ["task.txt"] })],
        script: (harness) => {
          harness.script(
            (req, ctx) => {
              fs.writeFileSync(
                path.join(req.cwd!, "task.txt"),
                "kept\n",
                "utf8",
              );
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "implemented",
                  changeSummary: "add task.txt",
                }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ slug: "ro-fail", step: "implement" }) },
          );
          harness.script(
            delivers({ summary: "accepted", qa: { verdict: "accept" } }),
            { when: whenTurn({ slug: "ro-fail", step: "qa" }) },
          );
          harness.script(
            (req) => {
              reviewCwd = req.cwd!;
              gitCommitLocal(req.cwd!, "from-failed-review.txt", "bad\n");
              fs.writeFileSync(
                path.join(req.cwd!, "scratch.txt"),
                "leftover\n",
                "utf8",
              );
              return fakeTurnResult(req, {
                stop: { kind: "infra", cause: stopCause },
              });
            },
            { when: whenTurn({ slug: "ro-fail", step: "review" }) },
          );
          if (stopCause === "crash") {
            harness.script(
              (req, ctx) => {
                expect(
                  fs.existsSync(path.join(req.cwd!, "from-failed-review.txt")),
                ).toBe(false);
                expect(fs.existsSync(path.join(req.cwd!, "scratch.txt"))).toBe(
                  false,
                );
                ctx.writeOutcome(
                  outcome({
                    ending: { ending: "integrate" },
                    summary: "approved",
                    verdict: "approve",
                    changeSummary: "add task.txt",
                  }),
                );
                return fakeTurnResult(req);
              },
              { when: whenTurn({ slug: "ro-fail", step: "review" }) },
            );
          }
        },
        assert: async ({ records, state, checkout }) => {
          const reviews = records.filter(
            (r) => r.slug === "ro-fail" && r.step === "review",
          );
          expect(reviews[0]!.stop).toEqual({ kind: "infra", cause: stopCause });
          expect(reviews[0]!.startCommit).toBeDefined();
          expect(reviews[0]!.commit).toBe(reviews[0]!.startCommit);
          expect(reviews[0]!.tree).toBe(reviews[0]!.startTree);
          if (stopCause === "crash") {
            expect(state.tasks["ro-fail"]!.status).toBe("merged");
            expect(reviews).toHaveLength(2);
            expect(
              fs.existsSync(path.join(checkout, "from-failed-review.txt")),
            ).toBe(false);
            expect(fs.existsSync(path.join(checkout, "scratch.txt"))).toBe(
              false,
            );
          } else {
            expect(reviews).toHaveLength(1);
            expect(reviewCwd).toBeDefined();
            const after = await headTreePair(reviewCwd!);
            expect(after.head).toBe(reviews[0]!.startCommit!);
            expect(after.tree).toBe(reviews[0]!.startTree!);
            expect(
              fs.existsSync(path.join(reviewCwd!, "from-failed-review.txt")),
            ).toBe(false);
            expect(fs.existsSync(path.join(reviewCwd!, "scratch.txt"))).toBe(
              false,
            );
          }
        },
      });
    }
  });

  it("restores a read-only turn's worktree after restart recovery, including local commits and branch switches", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const taskFile = task("ro-restart", { scope: ["task.txt"] });
      await runtime.store.tasks.write(taskFile);
      const ensured = await ensureTaskWorktree(runtime, taskFile);
      if (ensured.error) throw new Error(ensured.error);
      fs.writeFileSync(path.join(ensured.path, "task.txt"), "kept\n", "utf8");
      const baseCommit = await commitAll(
        runtime.repo,
        ensured.path,
        "author work",
      );
      if (!baseCommit) throw new Error("expected author commit");
      const start = await headTreePair(ensured.path, baseCommit);

      await runtime.store.startRecord(
        recordStart({
          slug: "ro-restart",
          step: "review",
          startCommit: start.head,
          startTree: start.tree,
        }),
      );

      // Simulate a crashed reviewer that edited, untracked, switched branch, and committed.
      const switched = Bun.spawnSync(
        ["git", "checkout", "-b", "reviewer-scratch"],
        { cwd: ensured.path },
      );
      expect(switched.exitCode).toBe(0);
      fs.writeFileSync(path.join(ensured.path, "task.txt"), "ruined\n", "utf8");
      gitCommitLocal(ensured.path, "reviewer-commit.txt", "stray\n");
      fs.writeFileSync(
        path.join(ensured.path, "reviewer-untracked.txt"),
        "scratch\n",
        "utf8",
      );

      await recoverLaunch(runtime);

      const after = await headTreePair(ensured.path);
      expect(after.head).toBe(start.head);
      expect(after.tree).toBe(start.tree);
      const branch = Bun.spawnSync(
        ["git", "rev-parse", "--abbrev-ref", "HEAD"],
        { cwd: ensured.path },
      )
        .stdout.toString()
        .trim();
      expect(branch).toBe(ensured.repos[0]!.branch);
      expect(fs.readFileSync(path.join(ensured.path, "task.txt"), "utf8")).toBe(
        "kept\n",
      );
      expect(
        fs.existsSync(path.join(ensured.path, "reviewer-commit.txt")),
      ).toBe(false);
      expect(
        fs.existsSync(path.join(ensured.path, "reviewer-untracked.txt")),
      ).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("keeps QA read-write so its test edits commit and merge", async () => {
    await runDispatchScenario({
      tasks: [task("qa-rw", { scope: ["task.txt", "qa-added.txt"] })],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "impl\n", "utf8");
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "implemented",
                changeSummary: "add task.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "qa-rw", step: "implement" }) },
        );
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(
              path.join(req.cwd!, "qa-added.txt"),
              "qa test\n",
              "utf8",
            );
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "added test and accepted",
                qa: { verdict: "accept" },
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ slug: "qa-rw", step: "qa" }) },
        );
        harness.script(
          delivers({
            summary: "approved",
            verdict: "approve",
            changeSummary: "add task.txt and qa-added.txt",
          }),
          { when: whenTurn({ slug: "qa-rw", step: "review" }) },
        );
      },
      assert: ({ state, checkout }) => {
        expect(state.tasks["qa-rw"]!.status).toBe("merged");
        expect(
          fs.readFileSync(path.join(checkout, "qa-added.txt"), "utf8"),
        ).toBe("qa test\n");
      },
    });
  });
});
