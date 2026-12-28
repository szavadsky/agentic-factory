import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import type { CheckResult } from "../../src/core/checks/types.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { commitTaskRepos } from "../../src/kernel/flow-commit.js";
import type { GateLoad } from "../../src/kernel/gates-types.js";
import {
  isInfraCheck,
  runDeclaredGate,
  runGates,
} from "../../src/kernel/gates.js";
import { semaphoresFor } from "../../src/kernel/semaphores.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

/** Shell single-quotes a path, so a temp dir with a quote cannot break a gate. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * A gate that logs its start in `shared/order.log` and waits for the test's
 * release file before logging its end. Holding the gate open lets the test
 * observe which worktrees run together, with no timing guess.
 */
function barrierGate(shared: string): string {
  return [
    `shared=${shellQuote(shared)}`,
    `printf 'start %s\\n' "$(basename "$PWD")" >> "$shared/order.log"`,
    `while [ ! -e "$shared/release" ]; do sleep 0.01; done`,
    `printf 'end %s\\n' "$(basename "$PWD")" >> "$shared/order.log"`,
  ].join("\n");
}

/** A gate that names its worktree and holds its place in the shared log. */
function loggedGate(log: string): string {
  const file = shellQuote(log);
  const stamp = `"$(basename "$PWD")"`;
  return `printf 'start %s\\n' ${stamp} >> ${file}; printf 'end %s\\n' ${stamp} >> ${file}`;
}

/** A shared scratch dir outside both worktrees; removed by the caller. */
function sharedDir(kind: string): string {
  return makeTmp(`gate-${kind}-`);
}

/** Lets every barrier gate in `shared` finish. */
function releaseGates(shared: string): void {
  fs.writeFileSync(path.join(shared, "release"), "");
}

function logKinds(log: string): string[] {
  return fs
    .readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => line.split(" ")[0] ?? "");
}

/** The worktree names in the log's `start` lines, in the order they started. */
function startedTrees(log: string): string[] {
  return fs
    .readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.startsWith("start "))
    .map((line) => line.slice("start ".length));
}

/** Waits up to ten seconds for `count` gates to log a start; false on timeout. */
async function waitForStarts(log: string, count: number): Promise<boolean> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(log) && startedTrees(log).length >= count) return true;
    await Bun.sleep(10);
  }
  return false;
}

/** The load evidence one check's record carries. */
function loadOf(check: CheckResult | undefined): GateLoad {
  return check!.details as GateLoad;
}

describe("gate runs across worktrees", () => {
  gateRunsAcrossWorktreesPart1();
  gateRunsAcrossWorktreesPart2();
  gateRunsAcrossWorktreesPart3();
  gateRunsAcrossWorktreesPart4();
  gateRunsAcrossWorktreesPart5();
  gateRunsAcrossWorktreesPart6();
  gateRunsAcrossWorktreesPart7();
});

function gateRunsAcrossWorktreesPart1() {
  it("runs two worktrees' gates concurrently when no gate declares a semaphore", async () => {
    const shared = sharedDir("parallel");
    const log = path.join(shared, "order.log");
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "probe", command: barrierGate(shared) }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const first = repo.createWorktree("probe-a");
      const second = repo.createWorktree("probe-b");

      const runs = Promise.all([
        runGates(runtime, first),
        runGates(runtime, second),
      ]);
      const bothStarted = await waitForStarts(log, 2);
      releaseGates(shared);
      const [a, b] = await runs;

      expect(bothStarted).toBe(true);
      expect(a.map((check) => check.ok)).toEqual([true]);
      expect(b.map((check) => check.ok)).toEqual([true]);
      expect(startedTrees(log).sort()).toEqual(
        [path.basename(first), path.basename(second)].sort(),
      );

      const loads = [loadOf(a[0]), loadOf(b[0])];
      expect(Math.max(...loads.map((load) => load.runningGates.start))).toBe(2);
      expect(Math.max(...loads.map((load) => load.runningGates.end))).toBe(2);
      for (const load of loads) {
        for (const span of Object.values(load.load)) {
          expect(Number.isFinite(span)).toBe(true);
        }
      }
    } finally {
      cleanupFlowRepo(repo);
      fs.rmSync(shared, { recursive: true, force: true });
    }
  });
}

function gateRunsAcrossWorktreesPart2() {
  it("serializes two worktrees' gates that name the same semaphore", async () => {
    const shared = sharedDir("serial");
    const log = path.join(shared, "order.log");
    const { repo, goal } = setupFlowRepo({
      repoSemaphores: [{ name: "shared-port", max: 1 }],
      gates: [
        {
          id: "probe",
          command: barrierGate(shared),
          semaphores: ["shared-port"],
        },
      ],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const first = repo.createWorktree("probe-a");
      const second = repo.createWorktree("probe-b");

      const runs = Promise.all([
        runGates(runtime, first),
        runGates(runtime, second),
      ]);
      // Both worktrees hold the same repo-scoped semaphore, so the second gate
      // cannot start while the first is held; the release lets both finish.
      const firstStarted = await waitForStarts(log, 1);
      const startedWhileHeld = startedTrees(log).length;
      releaseGates(shared);
      const [a, b] = await runs;

      expect(firstStarted).toBe(true);
      expect(startedWhileHeld).toBe(1);
      expect(a.map((check) => check.ok)).toEqual([true]);
      expect(b.map((check) => check.ok)).toEqual([true]);
      expect(logKinds(log)).toEqual(["start", "end", "start", "end"]);
      expect(startedTrees(log).sort()).toEqual(
        [path.basename(first), path.basename(second)].sort(),
      );
    } finally {
      cleanupFlowRepo(repo);
      fs.rmSync(shared, { recursive: true, force: true });
    }
  });
}

function gateRunsAcrossWorktreesPart3() {
  it.skipIf(process.platform === "win32")(
    "gives each worktree its own declared env dirs",
    async () => {
      const { repo, goal } = setupFlowRepo({
        gates: [
          {
            id: "probe",
            command:
              'printf \'%s\\n%s\\n\' "$GATE_SCRATCH" "$PWD" > "$PWD/where"',
            env: { GATE_SCRATCH: ".cache/gate-scratch" },
          },
        ],
      });
      try {
        const runtime = await makeRuntime(repo, goal, {
          fake: new FakeHarness({ id: "fake" }),
        });
        const trees = [repo.createWorktree("probe-a")];
        trees.push(repo.createWorktree("probe-b"));

        const runs = await Promise.all(
          trees.map((tree) => runGates(runtime, tree)),
        );
        expect(runs.map((checks) => checks[0]?.ok)).toEqual([true, true]);

        for (const tree of trees) {
          const scratch = path.join(tree, ".cache/gate-scratch");
          expect(fs.existsSync(scratch)).toBe(false);
          expect(fs.existsSync(path.join(tree, ".cache"))).toBe(false);
          const [reportedDir, reportedCwd = ""] = fs
            .readFileSync(path.join(tree, "where"), "utf8")
            .trim()
            .split("\n");
          expect(reportedDir).toBe(scratch);
          expect(fs.realpathSync(reportedCwd)).toBe(fs.realpathSync(tree));
        }
      } finally {
        cleanupFlowRepo(repo);
      }
    },
  );
}

function gateRunsAcrossWorktreesPart4() {
  it("reports an uncreatable env dir as infra, not a rejected run", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [
        {
          id: "probe",
          command: "printf ran > gate-ran.txt",
          env: { GATE_SCRATCH: "blocked" },
        },
      ],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const tree = repo.createWorktree("probe-blocked");
      fs.writeFileSync(path.join(tree, "blocked"), "not a directory");

      const checks = await runGates(runtime, tree);

      expect(checks).toHaveLength(1);
      expect(checks[0]?.ok).toBe(false);
      expect(isInfraCheck(checks[0]!)).toBe(true);
      expect(checks[0]?.summary).toBe("exit 126");
      expect(checks[0]?.output).toContain("GATE_SCRATCH");
      expect(checks[0]?.output).toContain("blocked");
      // The failing directory must not run the gate's command.
      expect(fs.existsSync(path.join(tree, "gate-ran.txt"))).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function gateRunsAcrossWorktreesPart5() {
  it("holds semaphores in name order, so opposite declarations cannot deadlock", async () => {
    const shared = sharedDir("order");
    const log = path.join(shared, "order.log");
    const { repo, goal } = setupFlowRepo({
      repoSemaphores: [
        { name: "alpha", max: 1 },
        { name: "beta", max: 1 },
      ],
      gates: [
        {
          id: "probe-a",
          command: loggedGate(log),
          semaphores: ["alpha", "beta"],
        },
        {
          id: "probe-b",
          command: loggedGate(log),
          semaphores: ["beta", "alpha"],
        },
      ],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const [gateA, gateB] = runtime.configs.repo.gates;
      const semaphores = semaphoresFor(runtime.configs);
      const tree = repo.createWorktree("probe-a");

      const [a, b] = await Promise.all([
        runDeclaredGate(tree, gateA!, semaphores),
        runDeclaredGate(tree, gateB!, semaphores),
      ]);

      expect(a.check.ok).toBe(true);
      expect(b.check.ok).toBe(true);
      expect(logKinds(log)).toEqual(["start", "end", "start", "end"]);
    } finally {
      cleanupFlowRepo(repo);
      fs.rmSync(shared, { recursive: true, force: true });
    }
  });
}

function gateRunsAcrossWorktreesPart6() {
  it("runs same-named semaphore gates of different repositories concurrently", async () => {
    const shared = sharedDir("cross-repo");
    const log = path.join(shared, "order.log");
    const first = setupFlowRepo({
      repoSemaphores: [{ name: "shared-port", max: 1 }],
      gates: [
        {
          id: "probe",
          command: barrierGate(shared),
          semaphores: ["shared-port"],
        },
      ],
    });
    const second = setupFlowRepo({
      repoSemaphores: [{ name: "shared-port", max: 1 }],
      gates: [
        {
          id: "probe",
          command: barrierGate(shared),
          semaphores: ["shared-port"],
        },
      ],
    });
    try {
      const firstRuntime = await makeRuntime(first.repo, first.goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const secondRuntime = await makeRuntime(second.repo, second.goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const firstTree = first.repo.createWorktree("probe-a");
      const secondTree = second.repo.createWorktree("probe-b");

      const runs = Promise.all([
        runGates(firstRuntime, firstTree),
        runGates(secondRuntime, secondTree),
      ]);
      const bothStarted = await waitForStarts(log, 2);
      releaseGates(shared);
      const [a, b] = await runs;

      expect(bothStarted).toBe(true);
      expect(a.map((check) => check.ok)).toEqual([true]);
      expect(b.map((check) => check.ok)).toEqual([true]);
      // Each repository keeps its own semaphore registry, so the two gates run together.
      expect(startedTrees(log).sort()).toEqual(
        [path.basename(firstTree), path.basename(secondTree)].sort(),
      );
    } finally {
      cleanupFlowRepo(first.repo);
      cleanupFlowRepo(second.repo);
      fs.rmSync(shared, { recursive: true, force: true });
    }
  });
}

function gateRunsAcrossWorktreesPart7() {
  it("commits without the scratch its gates left, embedded repos included", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [
        {
          id: "probe",
          command:
            'printf out > "$GATE_SCRATCH/out.txt" && git init -q "$GATE_SCRATCH/embedded"',
          env: { GATE_SCRATCH: ".cache/gate" },
        },
        {
          id: "other",
          command: 'printf x > "$OTHER/y.txt"',
          env: { OTHER: ".cache/other", DUP: ".cache/gate" },
        },
      ],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const tree = repo.createWorktree("gate-scratch-commit");
      fs.writeFileSync(path.join(tree, "work.txt"), "work");

      const checks = await runGates(runtime, tree);
      expect(checks.map((check) => check.ok)).toEqual([true, true]);
      expect(fs.existsSync(path.join(tree, ".cache/gate"))).toBe(false);
      expect(fs.existsSync(path.join(tree, ".cache/other"))).toBe(false);
      expect(fs.existsSync(path.join(tree, ".cache"))).toBe(false);

      // Simulate scratch left behind by a crashed gate: commits must still exclude it.
      const leftover = path.join(tree, ".cache/gate");
      fs.mkdirSync(leftover, { recursive: true });
      fs.writeFileSync(path.join(leftover, "out.txt"), "out");
      repo.git(["init", "-q", path.join(leftover, "embedded")]);

      const { sha } = await commitTaskRepos(
        runtime,
        "gate-scratch-commit",
        tree,
        "factory: work",
      );
      expect(sha).not.toBeNull();

      const committed = repo.git(["show", "--name-only", "--format=", sha!], {
        cwd: tree,
      }).stdout;
      expect(committed).toContain("work.txt");
      expect(committed).not.toContain(".cache");

      const status = repo.git(["status", "--porcelain"], { cwd: tree }).stdout;
      expect(status).toContain(".cache/");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("returns the code-126 infra check when a gate env parent is a file instead of rejecting during cleanup", async () => {
    const root = makeTmp("gate-env-file-parent-");
    try {
      fs.writeFileSync(path.join(root, "a"), "not a directory");
      const { check } = await runDeclaredGate(root, {
        id: "g",
        command: "true",
        env: { X: "a/b" },
      });
      expect(check.ok).toBe(false);
      expect(isInfraCheck(check)).toBe(true);
      expect(check.summary).toBe("exit 126");
      expect(fs.existsSync(path.join(root, "a"))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "never deletes through a symlinked gate env parent directory",
    async () => {
      const root = makeTmp("gate-env-symlink-parent-");
      const outside = makeTmp("gate-env-outside-");
      try {
        const outsideGate = path.join(outside, "gate");
        fs.mkdirSync(outsideGate, { recursive: true });
        fs.writeFileSync(path.join(outsideGate, "keep.txt"), "keep");
        fs.symlinkSync(outside, path.join(root, ".cache"), "dir");

        const { check } = await runDeclaredGate(root, {
          id: "g",
          command: "true",
          env: { TMPDIR: ".cache/gate" },
        });
        expect(check.ok).toBe(true);
        expect(fs.existsSync(path.join(outsideGate, "keep.txt"))).toBe(true);
        expect(fs.lstatSync(path.join(root, ".cache")).isSymbolicLink()).toBe(
          true,
        );
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
  );
}
