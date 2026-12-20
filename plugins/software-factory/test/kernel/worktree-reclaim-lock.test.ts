import { describe, expect, it, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "../../src/core/fs.js";
import { hostOs } from "../../src/core/os/index.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import { trackSeamGroup } from "../../src/core/seam-processes.js";
import {
  ensureTaskWorktree,
  reclaimTaskTree,
} from "../../src/kernel/worktree.js";
import {
  reclaimStateFor,
  removeWorktree,
  tryRemoveWorktree,
} from "../../src/kernel/worktree/sweep.js";
import { seamEnv, waitDead, waitForPid } from "../helpers/process.js";
import { terminalRecord } from "./drive-action.js";
import { withFlow } from "./flow-harness.js";
import { task } from "./helpers.js";
import {
  makeRepoSetRuntime,
  makeWorkspace,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo, writeTask } from "./s2-helpers.js";

/** Holder script: records its pid, then keeps `lock.txt` open in its cwd. */
const HOLDER_SCRIPT =
  `require("node:fs").writeFileSync("holder.pid", String(process.pid));` +
  `require("node:fs").openSync("lock.txt", "a");` +
  `setTimeout(() => {}, 60000);`;

function killGroupBestEffort(pid: number | undefined): void {
  if (pid !== undefined && pid > 1) hostOs().killGroup(pid, "SIGKILL");
}

/** Group-kills `holder`, waits for it to die, then retries removing `wt`. */
async function cleanupHolder(
  wt: string,
  holder: number | undefined,
): Promise<void> {
  killGroupBestEffort(holder);
  await waitDead(holder === undefined ? [] : [holder]);
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      fs.rmSync(wt, { recursive: true, force: true });
      return;
    } catch {
      if (attempt === 29) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** Spawns the detached holder in `cwd` and resolves with its pid. */
async function spawnHolder(
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<number> {
  spawn(process.execPath, ["-e", HOLDER_SCRIPT], {
    cwd,
    detached: true,
    stdio: "ignore",
    env,
  });
  return waitForPid(path.join(cwd, "holder.pid"));
}

/** Writes a task and ensures its worktree, for tests that reclaim a live tree. */
async function seeded(
  runtime: Parameters<typeof ensureTaskWorktree>[0],
  slug = "alpha",
) {
  const file = task(slug);
  await writeTask(runtime, file);
  const ensured = await ensureTaskWorktree(runtime, file);
  expect(ensured.error).toBeUndefined();
  return ensured;
}

describe("worktree reclaim with a live holder", () => {
  it("reclaims a terminal task tree with a tracked live holder in the same call", async () => {
    await withFlow({}, async ({ runtime }) => {
      const ensured = await seeded(runtime);
      const wt = ensured.path;
      let holder: number | undefined;
      let live: ReturnType<typeof trackSeamGroup> | undefined;
      try {
        await terminalRecord(runtime, "alpha", "cancel");
        holder = await spawnHolder(wt);
        // Register under the holder's real pid: the recorded identity a
        // seam spawn leaves behind (`trackSeamGroup` ignores pid <= 1).
        live = trackSeamGroup(wt, holder, newSeamId());
        const removed = await reclaimTaskTree(runtime, "alpha");
        expect(removed).toEqual([canonicalPath(wt)]);
        expect(fs.existsSync(wt)).toBe(false);
        expect(await waitDead([holder])).toEqual([]);
        expect(reclaimStateFor(runtime).failed.has("alpha")).toBe(false);
        expect(reclaimStateFor(runtime).holders.size).toBe(0);
      } finally {
        live?.();
        await cleanupHolder(wt, holder);
      }
    });
  }, 60_000);

  // POSIX-only: Windows' native process table carries no environment, so a
  // marked stray of a dead seam cannot be attributed there; Windows seam
  // membership is the tracked registration and job covered by the tests
  // above and below.
  it.skipIf(process.platform === "win32")(
    "clears a marked stray of a dead seam before removal starts",
    async () => {
      await withFlow({}, async ({ repo, runtime }) => {
        const ensured = await seeded(runtime);
        const wt = ensured.path;
        let holder: number | undefined;
        try {
          // Recorded identity: the FACTORY_SEAM marker of a seam that is no
          // longer live. No registration under the dir — the forced scan at
          // removal is what reaches it.
          holder = await spawnHolder(wt, {
            ...process.env,
            ...seamEnv(newSeamId()),
          });
          await removeWorktree(runtime.repo, repo.dir, wt);
          expect(fs.existsSync(wt)).toBe(false);
          expect(await waitDead([holder])).toEqual([]);
        } finally {
          await cleanupHolder(wt, holder);
        }
      });
    },
    60_000,
  );

  it.skipIf(process.platform !== "win32")(
    "names an unattributable holder by pid and locked path without killing it",
    async () => {
      await withFlow({}, async ({ repo, runtime }) => {
        const ensured = await seeded(runtime);
        const wt = ensured.path;
        let holder: number | undefined;
        const warnings: string[] = [];
        const warn = spyOn(console, "warn").mockImplementation(
          (...args: unknown[]) => {
            warnings.push(args.map(String).join(" "));
          },
        );
        try {
          // No recorded identity: an ordinary Bun process whose cwd is the
          // worktree and which also holds `lock.txt` open. Naming it by
          // open-handle identification is allowed; killing it on
          // cwd/handle evidence alone is not.
          holder = await spawnHolder(wt);
          const rejection = await removeWorktree(
            runtime.repo,
            repo.dir,
            wt,
          ).then(
            () => null,
            (e: unknown) => e,
          );
          expect(rejection).toBeInstanceOf(Error);
          const message =
            rejection instanceof Error ? rejection.message : String(rejection);
          expect(message).toContain(`pid ${holder}`);
          // Git removal deletes the locked file; the standing lock is the
          // holder's cwd on the worktree directory itself.
          expect(message).toContain(wt);
          expect(hostOs().isProcessAlive(holder)).toBe(true);
          expect(fs.existsSync(wt)).toBe(true);

          expect(
            await tryRemoveWorktree(
              runtime,
              runtime.repo,
              repo.dir,
              wt,
              "alpha",
            ),
          ).toBe(false);
          const state = reclaimStateFor(runtime);
          const retained = state.holders.get(wt) ?? "";
          expect(retained).toContain(`pid ${holder}`);
          expect(retained).toContain(wt);
          expect(state.failed.has("alpha")).toBe(true);
          const line = warnings.find((entry) =>
            entry.includes("[factory] reclaim: could not remove worktree"),
          );
          expect(line).toContain(`pid ${holder}`);
          expect(line).toContain(wt);
        } finally {
          warn.mockRestore();
          await cleanupHolder(wt, holder);
        }
      });
    },
    60_000,
  );

  it.skipIf(process.platform !== "win32")(
    "names a holder sitting in a subdirectory of the worktree",
    async () => {
      await withFlow({}, async ({ repo, runtime }) => {
        const ensured = await seeded(runtime);
        const wt = ensured.path;
        const sub = path.join(wt, "sub");
        fs.mkdirSync(sub);
        let holder: number | undefined;
        try {
          holder = await spawnHolder(sub);
          const rejection = await removeWorktree(
            runtime.repo,
            repo.dir,
            wt,
          ).then(
            () => null,
            (e: unknown) => e,
          );
          expect(rejection).toBeInstanceOf(Error);
          const message =
            rejection instanceof Error ? rejection.message : String(rejection);
          expect(message).toContain(`pid ${holder}`);
          expect(message).toContain(sub);
          expect(hostOs().isProcessAlive(holder)).toBe(true);
        } finally {
          await cleanupHolder(wt, holder);
        }
      });
    },
    60_000,
  );

  it.skipIf(process.platform !== "win32")(
    "keeps a failed repo's holder identity when its sibling repo removes cleanly",
    async () => {
      const { projects, goal } = makeWorkspace(2, [
        { id: "noop", command: "true" },
      ]);
      let wt0 = "";
      let wt1 = "";
      let holder: number | undefined;
      try {
        const runtime = await makeRepoSetRuntime(projects, goal);
        runtime.configs.repo.gitBackEnd = "git";
        const file = task("alpha");
        await writeTask(runtime, file);
        const ensured = await ensureTaskWorktree(runtime, file);
        expect(ensured.error).toBeUndefined();
        wt0 = canonicalPath(ensured.repos[0]!.path);
        wt1 = canonicalPath(ensured.repos[1]!.path);
        await terminalRecord(runtime, "alpha", "cancel");
        holder = await spawnHolder(wt0);
        const removed = await reclaimTaskTree(runtime, "alpha");
        expect(removed).toEqual([wt1]);
        expect(fs.existsSync(wt1)).toBe(false);
        expect(fs.existsSync(wt0)).toBe(true);
        const state = reclaimStateFor(runtime);
        expect(state.failed.has("alpha")).toBe(true);
        expect(state.holders.get(wt0) ?? "").toContain(`pid ${holder}`);
        expect(state.holders.has(wt1)).toBe(false);
      } finally {
        if (wt0 !== "") await cleanupHolder(wt0, holder);
        for (const repo of projects) cleanupFlowRepo(repo);
      }
    },
    90_000,
  );
});
