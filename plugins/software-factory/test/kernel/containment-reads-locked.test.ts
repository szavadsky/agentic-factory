import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { git } from "../../src/core/git/exec.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { repoFor } from "../../src/kernel/worktree/checkout.js";
import { squashTaskBranches } from "../../src/kernel/integrate/landing.js";
import { refMoveAndSync } from "../../src/kernel/integrate/merge.js";
import {
  containmentSnapshot,
  containmentViolation,
  ensureTaskWorktree,
} from "../../src/kernel/worktree.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";

const repos: ReturnType<typeof setupFlowRepo>["repo"][] = [];

afterEach(() => {
  for (const repo of repos.splice(0)) cleanupFlowRepo(repo);
});

describe("containment reads under a landing's lock section", () => {
  it("lets a sibling turn merge across a paused landing, and still parks a stray write", async () => {
    const { repo, goal } = setupFlowRepo();
    repos.push(repo);
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
    const paths = runtime.paths;
    const sibling = task("beta", { scope: ["beta.txt"] });
    await writeTask(runtime, sibling);
    const ensured = await ensureTaskWorktree(runtime, sibling);

    const ref = `refs/heads/${paths.integrationBranch}`;
    const head = (await git(paths.repoRoot, ["rev-parse", ref])).stdout.trim();
    const next = (
      await git(paths.repoRoot, [
        "commit-tree",
        `${head}^{tree}`,
        "-p",
        head,
        "-m",
        "landing",
      ])
    ).stdout.trim();

    // The landing is paused after update-ref and before reset; the sibling's
    // turn snapshots inside that window.
    let snapshot: ReturnType<typeof containmentSnapshot> | undefined;
    let settled = false;
    await refMoveAndSync(runtime, next, head, paths, async () => {
      snapshot = containmentSnapshot(runtime, ensured.path);
      void snapshot.then(() => {
        settled = true;
      });
      await sleep(300);
      expect(settled).toBe(false);
    });

    const taken = await snapshot!;
    expect(taken.integration).toBe(next);
    expect(taken.checkout.head).toBe(next);
    expect(
      await containmentViolation(runtime, ensured.path, ensured.branch, taken),
    ).toBeUndefined();

    // The sibling's turn writes in its worktree and lands through the
    // production squash and ref move, with no containment park.
    fs.writeFileSync(path.join(ensured.path, "beta.txt"), "beta\n", "utf8");
    await git(ensured.path, ["add", "beta.txt"]);
    await git(ensured.path, [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-m",
      "beta",
    ]);
    expect(
      await containmentViolation(runtime, ensured.path, ensured.branch, taken),
    ).toBeUndefined();
    const planned = await squashTaskBranches(runtime, sibling, 1, 1);
    expect(planned?.kind).toBe("plan");
    const plan = planned?.kind === "plan" ? planned.plan : undefined;
    expect(plan).toBeDefined();
    const move = plan!.refMoves[0]!;
    await refMoveAndSync(runtime, move.to, move.from, paths);
    const landed = (
      await git(paths.repoRoot, ["rev-parse", ref])
    ).stdout.trim();
    expect(landed).toBe(move.to);
    expect(fs.existsSync(path.join(paths.goalCheckout, "beta.txt"))).toBe(true);

    // A write outside the worktree, on a fresh snapshot, records an incident
    // without parking, while switching the task worktree branch still parks.
    const fresh = await containmentSnapshot(runtime, ensured.path);
    fs.writeFileSync(path.join(paths.goalCheckout, "stray.txt"), "x\n", "utf8");
    expect(
      await containmentViolation(runtime, ensured.path, ensured.branch, fresh),
    ).toBeUndefined();
    const incidents = (await runtime.store.listRecords()).filter(
      (r) => r.step === "containment",
    );
    expect(incidents).toHaveLength(1);
    expect(incidents[0]!.cause?.kind).toBe("outside-change");
    expect(incidents[0]!.cause?.detail).toContain(paths.goalCheckout);
    expect(incidents[0]!.cause?.detail).toContain("stray.txt");
    fs.rmSync(path.join(paths.goalCheckout, "stray.txt"));

    await git(ensured.path, ["checkout", "-b", "rogue"]);
    expect(
      await containmentViolation(runtime, ensured.path, ensured.branch, fresh),
    ).toContain("not the task branch");
  }, 60_000);

  it("does not hold the lock across the settle window of a parked stray write", async () => {
    const { repo, goal } = setupFlowRepo();
    repos.push(repo);
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
    const paths = runtime.paths;
    const sibling = task("beta", { scope: ["beta.txt"] });
    await writeTask(runtime, sibling);
    const ensured = await ensureTaskWorktree(runtime, sibling);
    const snapshot = await containmentSnapshot(runtime, ensured.path);
    fs.writeFileSync(path.join(paths.goalCheckout, "stray.txt"), "x\n", "utf8");

    // The stray write persists, so the check runs its full 5 x 200 ms settle
    // window. A landing taking the lock meanwhile must not wait for it.
    const { writeLock } = repoFor(runtime, paths);
    let done = false;
    const check = containmentViolation(
      runtime,
      ensured.path,
      ensured.branch,
      snapshot,
    ).finally(() => {
      done = true;
    });
    let worstWaitMs = 0;
    let probes = 0;
    while (!done) {
      await sleep(100);
      const asked = performance.now();
      await writeLock.runExclusive(async () => {
        worstWaitMs = Math.max(worstWaitMs, performance.now() - asked);
      });
      probes++;
    }
    expect(await check).toBeUndefined();
    const incidents = (await runtime.store.listRecords()).filter(
      (r) => r.step === "containment",
    );
    expect(incidents).toHaveLength(1);
    expect(incidents[0]!.cause?.kind).toBe("outside-change");
    expect(incidents[0]!.cause?.detail).toContain("stray.txt");
    expect(probes).toBeGreaterThanOrEqual(5);
    expect(worstWaitMs).toBeLessThan(500);
  }, 60_000);
});
