import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { commitAll } from "../../src/core/git/commit.js";
import { checkBase } from "../../src/kernel/baseline.js";
import { CLEANLINESS_CHECK } from "../../src/kernel/cleanliness.js";
import { runTaskGates } from "../../src/kernel/flow-gates.js";
import { judgeGoalHead } from "../../src/kernel/integrate.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { derive } from "../../src/kernel/derive.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import type {
  Action,
  KernelRuntime,
  TaskFile,
  TaskState,
} from "../../src/kernel/types.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  outcome,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";

interface Probe {
  dir: string;
  count: string;
}

function makeProbe(prefix: string): Probe {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, count: path.join(dir, "count") };
}

function lines(probe: Probe): string[] {
  try {
    return fs
      .readFileSync(probe.count, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "");
  } catch {
    return [];
  }
}

function cleanupProbe(probe: Probe): void {
  fs.rmSync(probe.dir, { recursive: true, force: true });
}

const quote = (value: string): string => `'${value}'`;

function gateCommand(probe: Probe): string {
  return `echo run >> ${quote(probe.count)}`;
}

/** Records the worktree it ran in, so task and merge setups are told apart. */
function setupCommand(probe: Probe): string {
  return `echo "$PWD" >> ${quote(probe.count)}`;
}

function commitFile(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  cwd: string,
  file: string,
  content: string,
  message: string,
): string {
  fs.writeFileSync(path.join(cwd, file), content, "utf8");
  repo.git(["add", file], { cwd });
  repo.git(["commit", "-m", message], { cwd });
  return repo.git(["rev-parse", "HEAD"], { cwd }).stdout.trim();
}

/** Drives one real action and returns the freshly derived state. */
async function drive(
  runtime: KernelRuntime,
  file: TaskFile,
  action: Action,
): Promise<TaskState> {
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  await executeTaskAction(runtime, file, action, 1, state.tasks[file.slug]!);
  const after = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  return after.tasks[file.slug]!;
}

describe("baseline setup reuse", () => {
  it("skips setup while the lockfile holds, re-runs it when the lockfile changes, and reuses a judged tree", async () => {
    const setup = makeProbe("factory-baseline-setup-");
    const gate = makeProbe("factory-baseline-gate-");
    const { repo, goal } = setupFlowRepo({
      setup: [setupCommand(setup)],
      gates: [{ id: "green", command: gateCommand(gate) }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const first = commitFile(
        repo,
        repo.dir,
        "bun.lock",
        '{"lockfileVersion": 1}\n',
        "factory: add lockfile",
      );

      const one = await checkBase(
        runtime.configs,
        runtime.store,
        repo.dir,
        "main",
        first,
      );
      expect(one.fresh).toBe(true);
      expect(one.ok).toBe(true);
      expect(lines(setup)).toHaveLength(1);
      expect(lines(gate)).toHaveLength(1);

      // A source change moves the base tree but not the lockfile: the kept
      // baseline worktree reuses its install.
      const second = commitFile(
        repo,
        repo.dir,
        "src.ts",
        "export const a = 1;\n",
        "source",
      );
      const two = await checkBase(
        runtime.configs,
        runtime.store,
        repo.dir,
        "main",
        second,
      );
      expect(two.fresh).toBe(true);
      expect(lines(setup)).toHaveLength(1);
      expect(lines(gate)).toHaveLength(2);

      // A lockfile change invalidates the setup.
      const third = commitFile(
        repo,
        repo.dir,
        "bun.lock",
        '{"lockfileVersion": 2}\n',
        "deps",
      );
      const three = await checkBase(
        runtime.configs,
        runtime.store,
        repo.dir,
        "main",
        third,
      );
      expect(three.fresh).toBe(true);
      expect(lines(setup)).toHaveLength(2);
      expect(lines(gate)).toHaveLength(3);

      // An empty commit carries the judged tree: no setup, no gate run.
      repo.git(["commit", "--allow-empty", "-m", "empty"], { cwd: repo.dir });
      const fourth = repo
        .git(["rev-parse", "HEAD"], { cwd: repo.dir })
        .stdout.trim();
      const four = await checkBase(
        runtime.configs,
        runtime.store,
        repo.dir,
        "main",
        fourth,
      );
      expect(four.fresh).toBe(false);
      expect(lines(setup)).toHaveLength(2);
      expect(lines(gate)).toHaveLength(3);

      const baselines = (await runtime.store.listRecords())
        .filter((record) => record.step === "baseline")
        .sort((a, b) => a.seq - b.seq);
      expect(baselines).toHaveLength(4);
      expect(baselines[3]!.reusedFrom).toBe(baselines[2]!.seq);
      expect(baselines[3]!.tree).toBe(baselines[2]!.tree);
      expect(baselines[3]!.wallMs).toBe(0);
      expect(baselines[3]!.checks).toEqual(baselines[2]!.checks);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(setup);
      cleanupProbe(gate);
    }
  }, 90_000);
});

describe("baseline judged-tree reuse", () => {
  it("reuses a judged red base tree without re-running the red gates", async () => {
    const gate = makeProbe("factory-baseline-red-");
    const { repo, goal } = setupFlowRepo({
      gates: [
        { id: "red", command: `echo run >> ${quote(gate.count)}; exit 1` },
      ],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const first = repo
        .git(["rev-parse", "HEAD"], { cwd: repo.dir })
        .stdout.trim();
      const one = await checkBase(
        runtime.configs,
        runtime.store,
        repo.dir,
        "main",
        first,
      );
      expect(one.fresh).toBe(true);
      expect(one.ok).toBe(false);
      expect(lines(gate)).toHaveLength(1);

      // An empty commit names the same tree: the red verdict already stands.
      repo.git(["commit", "--allow-empty", "-m", "empty"], { cwd: repo.dir });
      const second = repo
        .git(["rev-parse", "HEAD"], { cwd: repo.dir })
        .stdout.trim();
      const two = await checkBase(
        runtime.configs,
        runtime.store,
        repo.dir,
        "main",
        second,
      );
      expect(two.fresh).toBe(false);
      expect(two.ok).toBe(false);
      expect(lines(gate)).toHaveLength(1);

      const baselines = (await runtime.store.listRecords())
        .filter((record) => record.step === "baseline")
        .sort((a, b) => a.seq - b.seq);
      expect(baselines).toHaveLength(2);
      expect(baselines[1]!.reusedFrom).toBe(baselines[0]!.seq);
      expect(baselines[1]!.ok).toBe(false);
      expect(baselines[1]!.tree).toBe(baselines[0]!.tree);
      expect(baselines[1]!.checks).toEqual(baselines[0]!.checks);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(gate);
    }
  }, 90_000);
});

describe("cross-step reuse of step-scoped checks", () => {
  it("reuses a task tree red only on cleanliness as a green base and goal head", async () => {
    const gate = makeProbe("factory-cleanliness-reuse-");
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "green", command: gateCommand(gate) }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const integration = goalCheckout(repo, goal);
      const base = repo
        .git(["rev-parse", "HEAD"], { cwd: repo.dir })
        .stdout.trim();
      const file = task("a");
      const ensured = await ensureTaskWorktree(runtime, file);
      if (!ensured.path) throw new Error(ensured.error);
      // An agent turn stamps the range the task owns: the head it branched from.
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "a",
          step: "implement",
          round: 1,
          actor: "agent",
          base,
        },
        { ok: true, checks: [] },
      );
      // The gate passes; the committed backup is the cleanliness failure.
      fs.writeFileSync(path.join(ensured.path, "debug.bak"), "noise\n", "utf8");
      await commitAll(runtime.repo, ensured.path, "factory: debug backup");
      const run = await runTaskGates(
        runtime,
        file,
        { iteration: 1, slug: "a", round: 1 },
        ensured.path,
        new Set(),
        await runtime.store.listRecords(),
      );
      const taskChecks = (await runtime.store.listRecords())
        .filter((record) => record.step === "checks")
        .at(-1)!;
      expect(taskChecks.ok).toBe(false);
      expect(
        run.checks.find((check) => check.name === CLEANLINESS_CHECK)?.ok,
      ).toBe(false);
      expect(run.checks.find((check) => check.name === "green")?.ok).toBe(true);
      expect(lines(gate)).toHaveLength(1);

      // The head reaches the same tree: its gates are green and the
      // cleanliness red stays with the task.
      commitFile(repo, integration, "debug.bak", "noise\n", "factory: log");
      const judgement = await judgeGoalHead(
        runtime,
        1,
        await runtime.store.listRecords(),
      );
      expect(judgement?.record.seq).toBe(taskChecks.seq);
      expect(judgement?.red).toEqual([]);
      expect(
        (await runtime.store.listRecords()).filter(
          (record) => record.step === "goal-head",
        ),
      ).toHaveLength(0);

      // The base names that tree too: the judged gates stand, without the
      // task's cleanliness failure.
      repo.git(["merge", "--ff-only", "factory/demo"], { cwd: repo.dir });
      const head = repo
        .git(["rev-parse", "HEAD"], { cwd: repo.dir })
        .stdout.trim();
      const judged = await checkBase(
        runtime.configs,
        runtime.store,
        repo.dir,
        "main",
        head,
      );
      expect(judged.fresh).toBe(false);
      expect(judged.ok).toBe(true);
      expect(judged.checks.map((check) => check.name)).toEqual(["green"]);
      expect(lines(gate)).toHaveLength(1);
      const baseline = (await runtime.store.listRecords())
        .filter((record) => record.step === "baseline")
        .at(-1)!;
      expect(baseline.reusedFrom).toBe(taskChecks.seq);
      expect(baseline.ok).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(gate);
    }
  }, 90_000);
});

describe("merge-check setup reuse", () => {
  it("installs once in the kept merge scratch while the lockfile holds", async () => {
    const setup = makeProbe("factory-merge-setup-");
    const gate = makeProbe("factory-merge-gate-");
    const { repo, goal } = setupFlowRepo({
      setup: [setupCommand(setup)],
      gates: [{ id: "green", command: gateCommand(gate) }],
    });
    try {
      // The lockfile is on the head every task branch and merge starts from.
      repo.writeFile("bun.lock", '{"lockfileVersion": 1}\n');
      repo.commit("factory: add lockfile");
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          const slug = path.basename(req.cwd!);
          fs.writeFileSync(
            path.join(req.cwd!, `${slug}.txt`),
            "work\n",
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: `${slug} implemented` }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({ summary: "approved", verdict: "approve" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "review" }), fallback: true },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const checkout = goalCheckout(repo, goal);
      const a = task("a", { scope: ["a.txt"] });
      const b = task("b", { scope: ["b.txt"] });
      await writeTask(runtime, a);
      await writeTask(runtime, b);

      await drive(runtime, a, {
        kind: "step",
        slug: "a",
        step: "implement",
        round: 1,
      });
      await drive(runtime, a, {
        kind: "step",
        slug: "a",
        step: "review",
        round: 1,
      });
      commitFile(
        repo,
        checkout,
        "landing-one.txt",
        "one\n",
        "factory: landing one",
      );
      await drive(runtime, a, { kind: "merge", slug: "a" });

      await drive(runtime, b, {
        kind: "step",
        slug: "b",
        step: "implement",
        round: 1,
      });
      await drive(runtime, b, {
        kind: "step",
        slug: "b",
        step: "review",
        round: 1,
      });
      commitFile(
        repo,
        checkout,
        "landing-two.txt",
        "two\n",
        "factory: landing two",
      );
      await drive(runtime, b, { kind: "merge", slug: "b" });

      const records = await runtime.store.listRecords();
      expect(
        records.filter((record) => record.step === "merge-checks"),
      ).toHaveLength(2);
      // Two merge gate runs, one install in the kept merge scratch.
      const mergeSetups = lines(setup).filter((line) =>
        line.endsWith("-merge"),
      );
      expect(mergeSetups).toHaveLength(1);
      expect(lines(gate).length).toBeGreaterThanOrEqual(2);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(setup);
      cleanupProbe(gate);
    }
  }, 90_000);
});
