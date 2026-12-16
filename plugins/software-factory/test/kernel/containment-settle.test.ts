import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import { AsyncMutex } from "../../src/core/mutex.js";
import { git } from "../../src/core/git/exec.js";
import { integrationSurfaceChanges } from "../../src/kernel/worktree/containment-repos.js";
import { worktreeState } from "../../src/kernel/worktree/containment-state.js";
import type { RepoCheckoutState } from "../../src/kernel/worktree/types.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function checkout(): Promise<string> {
  const dir = makeTmp("settle-");
  dirs.push(dir);
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "t@example.com"]);
  await git(dir, ["config", "user.name", "t"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-m", "init"]);
  return dir;
}

async function checkoutState(dir: string): Promise<RepoCheckoutState> {
  const state = await worktreeState(dir);
  return { repoRoot: dir, path: dir, state, integration: state.head };
}

const none = { before: new Set<string>(), now: new Set<string>() };

async function settle(start: RepoCheckoutState, now: RepoCheckoutState) {
  const result = await integrationSurfaceChanges(
    start,
    now,
    () => false,
    async () => false,
    none,
    new AsyncMutex(),
  );
  return result.signals;
}

// checkout() alone spawns 5 git processes and each worktreeState reads more;
// at Windows spawn latency ~1.3s idle / ~10s under gate load a test needs
// minutes, not bun's 30s here (solo run: both tests timed out at 30000ms).
describe("integration checkout settle read", () => {
  it("does not breach on drift that is gone at the re-read", async () => {
    const dir = await checkout();
    const start = await checkoutState(dir);
    fs.writeFileSync(path.join(dir, "transient.txt"), "x\n");
    const drifted = await checkoutState(dir);
    fs.rmSync(path.join(dir, "transient.txt"));

    expect(await settle(start, drifted)).toEqual([]);
  }, 180_000);

  it("still breaches a write that persists outside the worktree", async () => {
    const dir = await checkout();
    const start = await checkoutState(dir);
    fs.writeFileSync(path.join(dir, "rogue.txt"), "x\n");
    const now = await checkoutState(dir);

    const breaches = await settle(start, now);
    expect(breaches).toHaveLength(1);
    expect(breaches[0]).toContain(
      `files changed outside the worktree in ${dir}`,
    );
    expect(breaches[0]).toContain("rogue.txt");
  }, 180_000);
});
