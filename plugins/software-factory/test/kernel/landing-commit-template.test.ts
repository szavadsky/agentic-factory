import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { mergeTask } from "../../src/kernel/integrate/merge-task.js";
import { baseConflictsOnOtherEpicWork } from "../../src/kernel/steward/cross-epic.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { noBound } from "../helpers/consult-bound.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { commitIn, parkAlpha } from "./base-sync-helpers.js";
import { deriveState, parked, task } from "./helpers.js";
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
        await runDispatch(runtime, { ...noBound, iteration: 1 });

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
        await runDispatch(runtime, { ...noBound, iteration: 2 });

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

describe("cross-epic attribution with templated landings", () => {
  it("attributes a cross-epic templated landing and keeps same-epic templated landings epic-scoped", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const [app, sibling] = projects as [TmpRepo, TmpRepo];
    try {
      setManifestTemplate(app, TEMPLATE);
      const runtime = await makeRepoSetRuntime(projects, goal);
      const [appRepo, siblingRepo] = runtime.repos;
      expect(appRepo).toBeDefined();
      expect(siblingRepo).toBeDefined();
      if (!appRepo || !siblingRepo) return;

      const alpha = task("e1.alpha", { epic: "e1", title: "Epic 1 alpha" });
      const ownEpic = task("e1.sibling", {
        epic: "e1",
        title: "Epic 1 sibling",
      });
      const otherEpic = task("e2.beta", {
        epic: "e2",
        title: "Epic 2 beta",
      });
      for (const t of [alpha, ownEpic, otherEpic]) {
        await runtime.store.writeTask(t);
      }

      // Cut e1.alpha's worktree before either templated landing happens.
      await ensureTaskWorktree(runtime, alpha);

      // Same-epic templated landing touches shared.txt in sibling repo: stays epic-scoped.
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: ownEpic.slug,
          step: "implement",
          round: 1,
          actor: "agent",
        },
        {
          ok: true,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "impl",
            changeSummary: "own epic change",
          }),
        },
      );
      const ownWt = await ensureTaskWorktree(runtime, ownEpic);
      const ownSiblingWt = ownWt.repos[1]?.path;
      expect(ownSiblingWt).toBeDefined();
      if (!ownSiblingWt) return;
      await commitWorktree(
        siblingRepo,
        sibling,
        ownSiblingWt,
        "shared.txt",
        "own\n",
        "own work",
      );
      await runChecksFor(runtime, ownEpic, ownWt.path);
      await mergeTask(
        runtime,
        ownEpic,
        1,
        await taskStateOf(runtime, ownEpic.slug),
      );
      await parked(runtime, alpha.slug, "base-conflict: shared.txt");

      const tasks = await runtime.store.listTasks();
      expect(
        await baseConflictsOnOtherEpicWork(
          runtime,
          tasks,
          await deriveState(runtime),
          [{ slug: alpha.slug, kind: "conflict" }],
        ),
      ).toBe(false);

      // Another epic's templated landing changes both repos (shared.txt in sibling, whose SHA is in refMoves[1].to).
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: otherEpic.slug,
          step: "implement",
          round: 1,
          actor: "agent",
        },
        {
          ok: true,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "impl",
            changeSummary: "other epic change",
          }),
        },
      );
      const otherWt = await ensureTaskWorktree(runtime, otherEpic);
      const otherAppWt = otherWt.repos[0]?.path;
      const otherSiblingWt = otherWt.repos[1]?.path;
      expect(otherAppWt).toBeDefined();
      expect(otherSiblingWt).toBeDefined();
      if (!otherAppWt || !otherSiblingWt) return;
      await commitWorktree(
        appRepo,
        app,
        otherAppWt,
        "app-only.txt",
        "app\n",
        "app work",
      );
      await commitWorktree(
        siblingRepo,
        sibling,
        otherSiblingWt,
        "shared.txt",
        "other\n",
        "other work",
      );
      await runChecksFor(runtime, otherEpic, otherWt.path);
      await mergeTask(
        runtime,
        otherEpic,
        1,
        await taskStateOf(runtime, otherEpic.slug),
      );

      expect(
        sibling
          .git(["log", "-1", "--format=%s", runtime.paths.integrationBranch])
          .stdout.trim(),
      ).toBe("ABCD e2.beta: Epic 2 beta");
      expect(
        await baseConflictsOnOtherEpicWork(
          runtime,
          tasks,
          await deriveState(runtime),
          [{ slug: alpha.slug, kind: "conflict" }],
        ),
      ).toBe(true);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  });
});
