import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { logger } from "../../src/core/logger.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { recoverLaunch } from "../../src/kernel/recovery.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { noBound } from "../helpers/consult-bound.js";
import { recordStart, task } from "./helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

describe("recovered-turn commit and merge conflict guard", () => {
  it("refuses a recovered-turn commit with unmerged index entries", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const ensured = await taskWorktree(runtime, "task", ["clash.txt"]);
      commitFile(repo, ensured.path, "clash.txt", "task\n", "task clash");
      const headBefore = headOf(repo, ensured.path);
      commitFile(
        repo,
        runtime.paths.goalCheckout,
        "clash.txt",
        "goal\n",
        "goal clash",
      );
      const merge = repo.git(
        ["merge", "--no-edit", runtime.paths.integrationBranch],
        { cwd: ensured.path, allowFail: true },
      );
      expect(merge.code).not.toBe(0);
      await startInterruptedTurn(runtime, ensured.startPoint);

      const { recovered, warnings } = await recoverCapturingWarnings(runtime);

      expect(recovered).toBe(1);
      expect(
        warnings.some(
          (line) =>
            line.includes("could not commit recovered turn of task") &&
            line.includes("unmerged index entries") &&
            line.includes("clash.txt"),
        ),
      ).toBe(true);
      expect(headOf(repo, ensured.path)).toBe(headBefore);
      expect(
        repo.git(["ls-files", "--unmerged"], { cwd: ensured.path }).stdout,
      ).toContain("clash.txt");
      expect(
        fs.readFileSync(path.join(ensured.path, "clash.txt"), "utf8"),
      ).toContain("<<<<<<<");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 300_000);

  it("refuses a recovered-turn commit when committed files carry conflict markers", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const ensured = await taskWorktree(runtime, "task", [
        "doc.txt",
        "task.txt",
      ]);
      fs.writeFileSync(
        path.join(ensured.path, "doc.txt"),
        "intro\n<<<<<<< HEAD\ntask\n=======\ngoal\n>>>>>>> main\n",
        "utf8",
      );
      repo.git(["add", "doc.txt"], { cwd: ensured.path });
      repo.git(["commit", "-m", "broken resolution"], { cwd: ensured.path });
      const headBefore = headOf(repo, ensured.path);
      fs.writeFileSync(
        path.join(ensured.path, "task.txt"),
        "recovered work\n",
        "utf8",
      );
      await startInterruptedTurn(runtime, ensured.startPoint);

      const { recovered, warnings } = await recoverCapturingWarnings(runtime);

      expect(recovered).toBe(1);
      expect(
        warnings.some(
          (line) =>
            line.includes("could not commit recovered turn of task") &&
            line.includes("files with conflict markers") &&
            line.includes("doc.txt"),
        ),
      ).toBe(true);
      expect(headOf(repo, ensured.path)).toBe(headBefore);
      expect(
        repo.git(["status", "--porcelain", "--", "task.txt"], {
          cwd: ensured.path,
        }).stdout,
      ).toContain("task.txt");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 300_000);

  it("still commits a clean recovered turn", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const ensured = await taskWorktree(runtime, "task", ["task.txt"]);
      const headBefore = headOf(repo, ensured.path);
      fs.writeFileSync(
        path.join(ensured.path, "task.txt"),
        "recovered work\n",
        "utf8",
      );
      await startInterruptedTurn(runtime, ensured.startPoint);

      const { recovered } = await recoverCapturingWarnings(runtime);

      expect(recovered).toBe(1);
      expect(headOf(repo, ensured.path)).not.toBe(headBefore);
      expect(
        repo.git(["log", "-1", "--format=%s"], { cwd: ensured.path }).stdout,
      ).toBe("factory: task commit recovered turn");
      expect(
        repo.git(["show", "HEAD:task.txt"], { cwd: ensured.path }).stdout,
      ).toBe("recovered work");
      expect(
        repo.git(["status", "--porcelain"], { cwd: ensured.path }).stdout,
      ).toBe("");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 300_000);

  it("parks a task whose worktree carries committed conflict markers before merging", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const ensured = await taskWorktree(runtime, "task", ["doc.txt"]);
      fs.writeFileSync(
        path.join(ensured.path, "doc.txt"),
        "<<<<<<< HEAD\ntask\n=======\ngoal\n>>>>>>> main\n",
        "utf8",
      );
      repo.git(["add", "doc.txt"], { cwd: ensured.path });
      repo.git(["commit", "-m", "broken resolution"], { cwd: ensured.path });
      const brokenHead = headOf(repo, ensured.path);
      commitFile(
        repo,
        runtime.paths.goalCheckout,
        "goal.txt",
        "goal advance\n",
        "goal advance",
      );

      await runDispatch(runtime, { ...noBound, iteration: 1 });

      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      expect(state.tasks.task!.status).toBe("parked");
      expect(state.tasks.task!.cause?.kind).toBe("conflict");
      expect(state.tasks.task!.cause?.detail).toContain("conflict markers");
      expect(state.tasks.task!.cause?.detail).toContain("doc.txt");
      expect(headOf(repo, ensured.path)).toBe(brokenHead);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 300_000);
});

async function taskWorktree(
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  slug: string,
  scope: string[],
) {
  const file = task(slug, { scope });
  await runtime.store.writeTask(file);
  const ensured = await ensureTaskWorktree(runtime, file);
  if (ensured.error !== undefined) throw new Error(ensured.error);
  return ensured;
}

function commitFile(
  repo: {
    git(
      args: string[],
      opts?: { allowFail?: boolean; cwd?: string },
    ): { code: number; stdout: string; stderr: string };
  },
  cwd: string,
  file: string,
  content: string,
  message: string,
): void {
  fs.writeFileSync(path.join(cwd, file), content, "utf8");
  repo.git(["add", "--", file], { cwd });
  const committed = repo.git(["commit", "-m", message], { cwd });
  expect(committed.code).toBe(0);
}

function headOf(
  repo: {
    git(
      args: string[],
      opts?: { allowFail?: boolean; cwd?: string },
    ): { code: number; stdout: string };
  },
  cwd: string,
): string {
  return repo.git(["rev-parse", "HEAD"], { cwd }).stdout;
}

function startInterruptedTurn(
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  base: string | undefined,
): Promise<unknown> {
  return runtime.store.startRecord(
    recordStart({
      slug: "task",
      step: "implement",
      ...(base === undefined ? {} : { base }),
    }),
  );
}

async function recoverCapturingWarnings(
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
): Promise<{ recovered: number; warnings: string[] }> {
  const warn = spyOn(logger, "warn");
  try {
    const recovered = await recoverLaunch(runtime);
    const warnings = warn.mock.calls.map((call) =>
      call
        .map((arg) => (arg instanceof Error ? arg.message : String(arg)))
        .join(" "),
    );
    return { recovered, warnings };
  } finally {
    warn.mockRestore();
  }
}
