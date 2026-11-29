import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CheckResult } from "../../src/core/checks/types.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import type { GateLoad } from "../../src/kernel/gates-types.js";
import { isInfraCheck, runGates } from "../../src/kernel/gates.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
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
  return fs.mkdtempSync(path.join(os.tmpdir(), `gate-${kind}-`));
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
});

function gateRunsAcrossWorktreesPart1() {
  it("runs two worktrees' gates concurrently when no gate declares a mutex", async () => {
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
  }, 30_000);
}

function gateRunsAcrossWorktreesPart2() {
  it("serializes two worktrees' gates that name the same mutex", async () => {
    const shared = sharedDir("serial");
    const log = path.join(shared, "order.log");
    const { repo, goal } = setupFlowRepo({
      gates: [
        { id: "probe", command: barrierGate(shared), serial: ["shared-port"] },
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
      // Both worktrees hold the same repo-scoped mutex, so the second gate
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
  }, 30_000);
}

function gateRunsAcrossWorktreesPart3() {
  it("gives each worktree its own declared env dirs", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [
        {
          id: "probe",
          command:
            'printf \'%s\\n%s\\n\' "$GATE_SCRATCH" "$PWD" > "$GATE_SCRATCH/where"',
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
        expect(fs.existsSync(scratch)).toBe(true);
        const [reportedDir, reportedCwd = ""] = fs
          .readFileSync(path.join(scratch, "where"), "utf8")
          .trim()
          .split("\n");
        expect(reportedDir).toBe(scratch);
        expect(fs.realpathSync(reportedCwd)).toBe(fs.realpathSync(tree));
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 30_000);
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
  }, 10_000);
}

function gateRunsAcrossWorktreesPart5() {
  it("holds mutexes in name order, so opposite declarations cannot deadlock", async () => {
    const shared = sharedDir("order");
    const log = path.join(shared, "order.log");
    const { repo, goal } = setupFlowRepo({
      gates: [
        { id: "probe", command: loggedGate(log), serial: ["alpha", "beta"] },
      ],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const reversed: KernelRuntime = {
        ...runtime,
        configs: {
          ...runtime.configs,
          repo: {
            ...runtime.configs.repo,
            gates: runtime.configs.repo.gates.map((gate) => ({
              ...gate,
              serial: [...gate.serial].reverse(),
            })),
          },
        },
      };
      // Same worktree, two gates with opposite serial order: sorted order
      // inside one runGateCommand keeps them deadlock-free.
      const tree = repo.createWorktree("probe-a");

      const [a, b] = await Promise.all([
        runGates(runtime, tree),
        runGates(reversed, tree),
      ]);

      expect(a[0]?.ok).toBe(true);
      expect(b[0]?.ok).toBe(true);
      expect(logKinds(log)).toEqual(["start", "end", "start", "end"]);
    } finally {
      cleanupFlowRepo(repo);
      fs.rmSync(shared, { recursive: true, force: true });
    }
  }, 10_000);
}

function gateRunsAcrossWorktreesPart6() {
  it("runs same-named serial gates of different repositories concurrently", async () => {
    const shared = sharedDir("cross-repo");
    const log = path.join(shared, "order.log");
    const first = setupFlowRepo({
      gates: [
        { id: "probe", command: barrierGate(shared), serial: ["shared-port"] },
      ],
    });
    const second = setupFlowRepo({
      gates: [
        { id: "probe", command: barrierGate(shared), serial: ["shared-port"] },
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
      // Each repository keys its own mutex, so the two gates start together.
      expect(startedTrees(log).sort()).toEqual(
        [path.basename(firstTree), path.basename(secondTree)].sort(),
      );
    } finally {
      cleanupFlowRepo(first.repo);
      cleanupFlowRepo(second.repo);
      fs.rmSync(shared, { recursive: true, force: true });
    }
  }, 30_000);
}
