import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import {
  bareFiles,
  gitIn,
  makeBackendGoal,
  removeGoal,
  tempGoalPaths,
} from "./backend-helpers.js";
import { expectLaunch } from "./e2e-helpers.js";
import { outcome } from "./test-env.js";

const PUSH_TIMEOUT_SEC = 5;
const PUSH_TIMEOUT_MS = PUSH_TIMEOUT_SEC * 1000;

interface HangingRemoteControl {
  hangFile: string;
  startedFile: string;
  enableHang(): void;
  disableHang(): void;
}

function gitRepoPaths(goal: { storeRoot?: string; bare?: string }): {
  storeRoot: string;
  bare: string;
} {
  if (!goal.storeRoot || !goal.bare) {
    throw new Error("expected git-repo goal to define storeRoot and bare");
  }
  return { storeRoot: goal.storeRoot, bare: goal.bare };
}

/**
 * Installs a controllable `remote.origin.receivepack` wrapper in the store's
 * local checkout. When `hangFile` exists, pushes touch `startedFile` and sleep
 * 30s (simulating a hanging network remote without touching the network);
 * otherwise pushes forward to `git-receive-pack`.
 */
function installHangingReceivePack(
  storeRoot: string,
  tempDir: string,
): HangingRemoteControl {
  const hangFile = path.join(tempDir, "hang.flag");
  const startedFile = path.join(tempDir, "push-started.flag");
  const wrapper = path.join(tempDir, "receive-pack-wrapper.sh");
  const script = [
    "#!/usr/bin/env bash",
    `if [ -f ${JSON.stringify(hangFile)} ]; then`,
    `  : > ${JSON.stringify(startedFile)}`,
    "  sleep 30",
    "fi",
    'exec git-receive-pack "$@"',
    "",
  ].join("\n");
  fs.writeFileSync(wrapper, script, { encoding: "utf8", mode: 0o755 });
  gitIn(storeRoot, ["config", "remote.origin.receivepack", wrapper]);
  return {
    hangFile,
    startedFile,
    enableHang() {
      fs.rmSync(startedFile, { force: true });
      fs.writeFileSync(hangFile, "1\n", "utf8");
    },
    disableHang() {
      fs.rmSync(hangFile, { force: true });
    },
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

describe("git-repo push timeout and recovery", () => {
  it.skipIf(process.platform === "win32")(
    "bounds a hanging git push and leaves the store usable",
    async () => {
      const goal = await makeBackendGoal("git-repo");
      try {
        const { storeRoot, bare } = gitRepoPaths(goal);
        const remote = installHangingReceivePack(storeRoot, goal.temp);
        remote.enableHang();

        const store = createArtifactStore(
          tempGoalPaths(goal.repo),
          {},
          { pushTimeoutSec: PUSH_TIMEOUT_SEC },
        );

        const startedAt = Date.now();
        await expect(
          store.writeFile("notes.txt", "local-first\n"),
        ).rejects.toThrow(/push/i);
        const elapsedMs = Date.now() - startedAt;
        expect(elapsedMs).toBeLessThan(PUSH_TIMEOUT_MS + 10_000);

        // Local write and commit completed; the store remains readable and clean.
        expect(await store.readFile("notes.txt")).toBe("local-first\n");
        expect(
          gitIn(storeRoot, ["ls-tree", "-r", "--name-only", "HEAD"]),
        ).toContain("demo/notes.txt");
        expect(gitIn(storeRoot, ["status", "--porcelain"])).toBe("");
        expect(bareFiles(bare)).not.toContain("demo/notes.txt");

        // Further reads and writes continue to work once the remote recovers.
        remote.disableHang();
        await store.writeFile("recovered.txt", "ok\n");
        expect(bareFiles(bare)).toContain("demo/notes.txt");
        expect(bareFiles(bare)).toContain("demo/recovered.txt");
      } finally {
        removeGoal(goal);
      }
    },
    60_000,
  );

  it.skipIf(process.platform === "win32")(
    "keeps the push timeout outside the checkout queue so local commits do not block on the network",
    async () => {
      const goal = await makeBackendGoal("git-repo");
      try {
        const { storeRoot } = gitRepoPaths(goal);
        const remote = installHangingReceivePack(storeRoot, goal.temp);
        remote.enableHang();

        const store = createArtifactStore(
          tempGoalPaths(goal.repo),
          {},
          { pushTimeoutSec: PUSH_TIMEOUT_SEC },
        );

        let firstSettled = false;
        const firstWrite = store.writeFile("first.txt", "1\n").finally(() => {
          firstSettled = true;
        });

        // Wait until the first write has released the checkout queue and entered `git push`.
        await waitFor(() => fs.existsSync(remote.startedFile));
        expect(firstSettled).toBe(false);

        // Start a second write while the first push is actively hanging on the network.
        const secondWrite = store.writeFile("second.txt", "2\n");

        // The second write must acquire the checkout queue and commit locally BEFORE
        // the first write's push timeout expires.
        await waitFor(() =>
          gitIn(storeRoot, ["ls-tree", "-r", "--name-only", "HEAD"])
            .split("\n")
            .includes("demo/second.txt"),
        );
        expect(firstSettled).toBe(false);

        await expect(firstWrite).rejects.toThrow(/push/i);
        await expect(secondWrite).rejects.toThrow(/push/i);
        expect(await store.readFile("first.txt")).toBe("1\n");
        expect(await store.readFile("second.txt")).toBe("2\n");
      } finally {
        removeGoal(goal);
      }
    },
    60_000,
  );

  it.skipIf(process.platform === "win32")(
    "retries a failed push on the next store write even when there is no new diff",
    async () => {
      const goal = await makeBackendGoal("git-repo");
      try {
        const { storeRoot, bare } = gitRepoPaths(goal);
        const remote = installHangingReceivePack(storeRoot, goal.temp);
        remote.enableHang();

        const store = createArtifactStore(
          tempGoalPaths(goal.repo),
          {},
          { pushTimeoutSec: PUSH_TIMEOUT_SEC },
        );
        await expect(
          store.writeFile("notes.txt", "unpushed\n"),
        ).rejects.toThrow(/push/i);
        expect(bareFiles(bare)).not.toContain("demo/notes.txt");

        remote.disableHang();
        // Re-writing the exact same content leaves changedPaths() empty, yet the
        // store must still retry and land the unpushed commit on origin.
        await store.writeFile("notes.txt", "unpushed\n");
        expect(bareFiles(bare)).toContain("demo/notes.txt");
      } finally {
        removeGoal(goal);
      }
    },
    60_000,
  );

  it.skipIf(process.platform === "win32")(
    "retries a failed push at launch",
    async () => {
      const goal = await makeBackendGoal("git-repo");
      try {
        const { storeRoot, bare } = gitRepoPaths(goal);
        const remote = installHangingReceivePack(storeRoot, goal.temp);
        remote.enableHang();

        const store = createArtifactStore(
          tempGoalPaths(goal.repo),
          {},
          { pushTimeoutSec: PUSH_TIMEOUT_SEC },
        );
        await expect(
          store.writeFile("prelaunch.txt", "pending\n"),
        ).rejects.toThrow(/push/i);
        expect(bareFiles(bare)).not.toContain("demo/prelaunch.txt");

        // Remote recovers before the next launch (new process / store instance).
        remote.disableHang();

        let pushedBeforeFirstTurn = false;
        const harness = new FakeHarness({ id: "fake" });
        harness.script((req, ctx) => {
          pushedBeforeFirstTurn =
            bareFiles(bare).includes("demo/prelaunch.txt");
          ctx.writeOutcome(outcome({ summary: "goal done", decision: "done" }));
          return fakeTurnResult(req);
        });

        await expectLaunch(0, goal.repo, harness);
        expect(pushedBeforeFirstTurn).toBe(true);
      } finally {
        removeGoal(goal);
      }
    },
    120_000,
  );

  it("pushes the existing history when the configured remote changes", async () => {
    const goal = await makeBackendGoal("git-repo");
    try {
      const { storeRoot } = gitRepoPaths(goal);
      const newBare = path.join(goal.temp, "remote-changed.git");
      execFileSync("git", ["init", "--bare", "-b", "main", newBare], {
        stdio: "pipe",
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
      });

      const repoYamlPath = path.join(goal.repo.dir, ".factory", "repo.yaml");
      const repoYaml = yaml.parse(fs.readFileSync(repoYamlPath, "utf8"));
      repoYaml.artifacts.remote = newBare;
      fs.writeFileSync(repoYamlPath, yaml.stringify(repoYaml), "utf8");

      const store = createArtifactStore(tempGoalPaths(goal.repo), {});
      await store.ensureLayout();

      expect(bareFiles(newBare)).toContain("demo/intent.md");
      expect(gitIn(storeRoot, ["remote", "get-url", "origin"])).toBe(newBare);
    } finally {
      removeGoal(goal);
    }
  }, 60_000);
});
