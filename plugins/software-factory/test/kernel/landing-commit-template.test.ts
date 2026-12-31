import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { mergeTask } from "../../src/kernel/integrate/merge-task.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { commitIn, parkAlpha } from "./base-sync-helpers.js";
import { task } from "./helpers.js";
import { stewardAliases } from "./merge-conflict-steward-helpers.js";
import {
  commitWorktree,
  headOf,
  makeRepoSetRuntime,
  makeWorkspace,
  runChecksFor,
  taskStateOf,
} from "./multirepo-landing-helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { lastCallReviewFlows } from "./last-call-flows.js";
import { outcome } from "./test-env.js";

const TEMPLATE =
  "ABCD {{taskSlug}}: {{taskShortDescription}}\\n\\n{{shortAgenticDescriptionOfChanges}}\\n\\nRelated reqs: {{relatedIntentSlugs}}";

function setManifestTemplate(
  repo: TmpRepo,
  commitMessageTemplate: string | undefined,
): void {
  const repoYamlPath = path.join(repo.dir, ".factory", "repo.yaml");
  const current = yaml.parse(fs.readFileSync(repoYamlPath, "utf8")) as Record<
    string,
    unknown
  >;
  if (commitMessageTemplate === undefined) {
    delete current.commitMessageTemplate;
  } else {
    current.commitMessageTemplate = commitMessageTemplate;
  }
  repo.writeFile(".factory/repo.yaml", yaml.stringify(current));
  repo.commit("configure commit message template");
}

describe("templated landing commit message", () => {
  it("renders the manifest template once with real newlines in every changed repo and ignores sibling repo.yaml", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const [app, sibling] = projects as [TmpRepo, TmpRepo];
    try {
      setManifestTemplate(app, TEMPLATE);
      // Sibling carries its own repo.yaml with an invalid/conflicting template;
      // the kernel must never read it.
      sibling.writeFile(
        ".factory/repo.yaml",
        "baseBranch: main\ncommitMessageTemplate: 'SIBLING {{unknownParam}}'\n",
      );
      sibling.commit("sibling repo config");

      const runtime = await makeRepoSetRuntime(projects, goal);
      const branch = runtime.paths.integrationBranch;
      const file = task("alpha", {
        title: "Add templated commits",
        relatedIntentSlugs: [
          "CommitMessageTemplate",
          "SameCommitMessageForAllAffectedRepos",
        ],
      });
      await runtime.store.writeTask(file);
      const baseMeta = {
        iteration: 1,
        slug: file.slug,
        round: 1,
        actor: "agent" as const,
      };
      await runtime.store.appendRecord(
        { ...baseMeta, step: "implement" },
        {
          ok: true,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "implemented",
            changeSummary: "implementer summary",
          }),
        },
      );
      await runtime.store.appendRecord(
        { ...baseMeta, step: "review" },
        {
          ok: true,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "approved",
            verdict: "approve",
            changeSummary: "Rendered landing messages across repos",
          }),
        },
      );

      const ensured = await ensureTaskWorktree(runtime, file);
      expect(ensured.error).toBeUndefined();
      for (const [index, repo] of projects.entries()) {
        const runtimeRepo = runtime.repos[index];
        const worktreeRepo = ensured.repos[index];
        expect(runtimeRepo).toBeDefined();
        expect(worktreeRepo).toBeDefined();
        if (!runtimeRepo || !worktreeRepo) continue;
        await commitWorktree(
          runtimeRepo,
          repo,
          worktreeRepo.path,
          `work-${index}.txt`,
          `work ${index}\n`,
          `work ${index}`,
        );
      }
      await runChecksFor(runtime, file, ensured.path);
      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "alpha"));

      const expectedMessage =
        "ABCD alpha: Add templated commits\n\nRendered landing messages across repos\n\nRelated reqs: CommitMessageTemplate, SameCommitMessageForAllAffectedRepos";
      for (const repo of projects) {
        const message = repo
          .git(["log", "-1", "--format=%B", branch])
          .stdout.trimEnd();
        expect(message).toBe(expectedMessage);
      }
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  });

  it("keeps factory: merge <slug> when no template is configured", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const [app] = projects as [TmpRepo, TmpRepo];
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const branch = runtime.paths.integrationBranch;
      const file = task("beta", { title: "Plain landing" });
      await runtime.store.writeTask(file);
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: file.slug,
          step: "implement",
          round: 1,
          actor: "agent",
        },
        { ok: true },
      );
      const ensured = await ensureTaskWorktree(runtime, file);
      const primaryRuntimeRepo = runtime.repos[0];
      const primaryWorktree = ensured.repos[0];
      expect(primaryRuntimeRepo).toBeDefined();
      expect(primaryWorktree).toBeDefined();
      if (primaryRuntimeRepo && primaryWorktree) {
        await commitWorktree(
          primaryRuntimeRepo,
          app,
          primaryWorktree.path,
          "solo.txt",
          "solo\n",
          "solo work",
        );
      }
      await runChecksFor(runtime, file, ensured.path);
      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "beta"));

      expect(
        app.git(["log", "-1", "--format=%B", branch]).stdout.trimEnd(),
      ).toBe("factory: merge beta");
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  });

  it.skipIf(process.platform === "win32")(
    "applies the template to a steward-resolved landing",
    async () => {
      // Last-call review: the first call is the last call, so alpha's reject parks.
      const { repo, goal } = setupFlowRepo({
        process: { flows: lastCallReviewFlows() },
        aliases: stewardAliases,
      });
      const checkout = goalCheckout(repo, goal);
      try {
        setManifestTemplate(repo, TEMPLATE);

        const harness = new FakeHarness({ id: "fake" });
        parkAlpha(harness, "clash.txt", "alpha\n");
        scriptStallLeave(harness, ["alpha"]);
        const runtime = await makeRuntime(repo, goal, { fake: harness });
        await writeTask(runtime, task("alpha", { scope: ["clash.txt"] }));
        await runDispatch(runtime, { iteration: 1 });

        // Move goal head on the base-conflict file so beta parks on base-conflict
        // and lands through the wave-end steward.
        commitIn(
          repo,
          checkout,
          "clash.txt",
          "integration\n",
          "factory: merge clashing task",
        );
        harness.script((req, ctx) => {
          if (!req.cwd) throw new Error("missing cwd");
          fs.writeFileSync(path.join(req.cwd, "beta.txt"), "beta\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "beta left the conflict",
              changeSummary: "Added beta feature with conflict resolution",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script(
          (req, ctx) => {
            if (!req.cwd) throw new Error("missing cwd");
            fs.writeFileSync(
              path.join(req.cwd, "clash.txt"),
              "steward-resolved\n",
              "utf8",
            );
            ctx.writeOutcome(
              outcome({ summary: "steward resolved the base conflict" }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "steward" }) },
        );

        await writeTask(
          runtime,
          task("beta", {
            base: "alpha",
            title: "Steward resolved feature",
            relatedIntentSlugs: ["CommitMessageTemplate"],
            scope: ["beta.txt"],
          }),
        );
        await runDispatch(runtime, { iteration: 2 });

        const records = await runtime.store.listRecords();
        const state = derive(
          await runtime.store.listTasks(),
          records,
          runtime.configs.process.flows,
        );
        expect(state.tasks.beta?.status).toBe("merged");

        const landedMessage = repo
          .git(["log", "-1", "--format=%B", `factory/${goal}`])
          .stdout.trimEnd();
        expect(landedMessage).toBe(
          "ABCD beta: Steward resolved feature\n\nAdded beta feature with conflict resolution\n\nRelated reqs: CommitMessageTemplate",
        );
        expect(headOf(repo, `factory/${goal}`)).not.toBe("");
      } finally {
        cleanupFlowRepo(repo);
      }
    },
  );
});
