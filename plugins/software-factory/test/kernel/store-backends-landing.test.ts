import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import {
  STORE_PICK_STEP,
  createArtifactStore,
  landStoreCommitsWithReport,
} from "../../src/kernel/store-backend.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import {
  branchFiles,
  gitIn,
  makeBackendGoal,
  removeGoal,
  runClosingLaunch,
  runFirstLaunch,
} from "./backend-helpers.js";

const PICK_SUBJECT = "cherry-pick: factory: demo artifacts";

describe("KERNEL0 scenario over every artifact backend", () => {
  describe("same-repo landing", () => {
    it("lands the first launch's writes on the goal branch before the relaunch", async () => {
      const goal = await makeBackendGoal("same-repo");
      try {
        await runFirstLaunch(goal);
        const landed = branchFiles(goal.repo, "factory/demo");
        for (const file of [
          ".factory/artifacts/demo/plan.md",
          ".factory/artifacts/demo/tasks/alpha.md",
          ".factory/artifacts/demo/iterations/1/summary.md",
        ]) {
          expect(landed).toContain(file);
        }
        expect(
          landed.some((file) => /records\/[^/]+\/end\.yaml$/.test(file)),
        ).toBe(false);
        expect(
          fs.readdirSync(goal.recordsDir).some((name) => /^\d{5}-/.test(name)),
        ).toBe(true);
        // The relaunch reads what the first launch wrote and lands its own
        // last writes on the same branch.
        await runClosingLaunch(goal);
        expect(branchFiles(goal.repo, "factory/demo")).toContain(
          ".factory/artifacts/demo/iterations/2/summary.md",
        );
      } finally {
        removeGoal(goal);
      }
    }, 180_000);

    it.skipIf(process.platform === "win32")(
      "aborts a mid-batch conflict and replays per sha with the same report",
      async () => {
        const repo = createTmpRepo();
        try {
          repo.writeFile(
            ".factory/repo.yaml",
            "baseBranch: main\nartifactRoot: .factory/artifacts\nartifacts: { backend: same-repo }\n",
          );
          repo.writeFile(".factory/artifacts/demo/notes.txt", "initial\n");
          repo.commit("factory config");
          const paths = resolveGoalPaths(
            loadConfigs(repo.dir),
            repo.dir,
            "demo",
          );
          const store = createArtifactStore(paths, {});
          fs.mkdirSync(path.dirname(paths.goalCheckout), { recursive: true });
          const checkout = repo.createWorktree(
            "factory/demo",
            paths.goalCheckout,
          );
          gitIn(checkout, ["rm", ".factory/artifacts/demo/notes.txt"]);
          fs.mkdirSync(path.join(checkout, ".factory/artifacts/demo"), {
            recursive: true,
          });
          // The store adds extra.txt with this content, so its pick lands empty.
          fs.writeFileSync(
            path.join(checkout, ".factory/artifacts/demo/extra.txt"),
            "x\n",
          );
          gitIn(checkout, ["add", ".factory/artifacts/demo/extra.txt"]);
          gitIn(checkout, [
            "commit",
            "-m",
            "remove notes and pre-add extra on branch",
          ]);

          const storeHead = (): string =>
            repo.git(["rev-parse", "HEAD"]).stdout.trim();
          await store.writeFile("first.txt", "first\n");
          const first = storeHead();
          await store.writeFile("notes.txt", "conflicting store write\n");
          const conflicting = storeHead();
          await store.writeFile("extra.txt", "x\n");
          const empty = storeHead();
          await store.writeFile("third.txt", "third\n");
          const third = storeHead();

          const preLanding = gitIn(checkout, ["rev-parse", "HEAD"]);
          const result = await landStoreCommitsWithReport(paths, { store });

          // Per-sha semantics: every clean commit lands in order, the empty one
          // is skipped and still reported as landed, only the conflict is kept.
          expect(result.landed).toEqual([first, empty, third]);
          expect(result.conflicts).toHaveLength(1);
          expect(result.conflicts[0]?.sha).toBe(conflicting);
          expect(result.conflicts[0]?.paths).toEqual([
            ".factory/artifacts/demo/notes.txt",
          ]);

          // The batch committed first.txt, then stopped on the conflict; its
          // abort reset to the pre-batch head and the replay re-picked the chunk.
          const reflog = gitIn(checkout, ["reflog", "--format=%gs"]).split(
            "\n",
          );
          const batchAbort = reflog.indexOf(`reset: moving to ${preLanding}`);
          expect(batchAbort).toBeGreaterThan(-1);
          expect(
            reflog.slice(0, batchAbort).filter((line) => line === PICK_SUBJECT),
          ).toHaveLength(2); // replay of first.txt and third.txt
          expect(
            reflog
              .slice(batchAbort + 1)
              .filter((line) => line === PICK_SUBJECT),
          ).toHaveLength(1); // the batch's first.txt before it stopped

          const goalDir = path.join(checkout, ".factory/artifacts/demo");
          expect(fs.readFileSync(path.join(goalDir, "first.txt"), "utf8")).toBe(
            "first\n",
          );
          expect(fs.readFileSync(path.join(goalDir, "third.txt"), "utf8")).toBe(
            "third\n",
          );
          expect(fs.readFileSync(path.join(goalDir, "extra.txt"), "utf8")).toBe(
            "x\n",
          );
          expect(fs.existsSync(path.join(goalDir, "notes.txt"))).toBe(false);
          expect(gitIn(checkout, ["status", "--porcelain"])).toBe("");
          expect(
            repo.git(["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"], {
              cwd: checkout,
              allowFail: true,
            }).code,
          ).not.toBe(0);
          expect(
            [
              ...gitIn(checkout, ["log", "--format=%B%x00", "-5"]).matchAll(
                /\(cherry picked from commit ([0-9a-f]{40})\)/g,
              ),
            ].map((found) => found[1]),
          ).toEqual([third, first]);

          const records = (await store.listRecords()).filter(
            (record) => record.step === STORE_PICK_STEP,
          );
          expect(records).toHaveLength(1);
          expect(records[0]?.ok).toBe(false);
          expect(records[0]?.commit).toBe(conflicting);
          expect(records[0]?.cause?.kind).toBe("conflict");
          expect(records[0]?.cause?.detail).toContain(conflicting);
          expect(records[0]?.cause?.detail).toContain(
            ".factory/artifacts/demo/notes.txt",
          );

          // The conflict and the empty pick stay on the store; retrying records
          // no second failure and commits nothing.
          const head = gitIn(checkout, ["rev-parse", "HEAD"]);
          expect(await landStoreCommitsWithReport(paths, { store })).toEqual({
            landed: [empty],
            conflicts: result.conflicts,
          });
          expect(gitIn(checkout, ["rev-parse", "HEAD"])).toBe(head);
          expect(
            (await store.listRecords()).filter(
              (record) => record.step === STORE_PICK_STEP,
            ),
          ).toHaveLength(1);
        } finally {
          repo.cleanup();
        }
      },
      // Two landing passes with batch abort and per-sha replay exceed 60 s under load.
      180_000,
    );

    it.skipIf(process.platform === "win32")(
      "keeps the first chunk landed when the second chunk's conflict aborts it",
      async () => {
        const repo = createTmpRepo();
        try {
          repo.writeFile(
            ".factory/repo.yaml",
            "baseBranch: main\nartifactRoot: .factory/artifacts\nartifacts: { backend: same-repo }\n",
          );
          repo.writeFile(".factory/artifacts/demo/notes.txt", "initial\n");
          repo.commit("factory config");
          const paths = resolveGoalPaths(
            loadConfigs(repo.dir),
            repo.dir,
            "demo",
          );
          const store = createArtifactStore(paths, {});
          fs.mkdirSync(path.dirname(paths.goalCheckout), { recursive: true });
          const checkout = repo.createWorktree(
            "factory/demo",
            paths.goalCheckout,
          );
          gitIn(checkout, ["rm", ".factory/artifacts/demo/notes.txt"]);
          gitIn(checkout, ["commit", "-m", "remove notes on branch"]);
          const preLanding = gitIn(checkout, ["rev-parse", "HEAD"]);

          const storeHead = (): string =>
            repo.git(["rev-parse", "HEAD"]).stdout.trim();
          const pending: string[] = [];
          for (let i = 1; i <= 200; i++) {
            const name = `chunk/f${String(i).padStart(3, "0")}.txt`;
            await store.writeFile(name, `chunk ${i}\n`);
            pending.push(storeHead());
          }
          await store.writeFile("after-chunk-one.txt", "after chunk one\n");
          pending.push(storeHead());
          await store.writeFile("notes.txt", "conflicting second-chunk write");
          const conflicting = storeHead();
          pending.push(conflicting);
          await store.writeFile("after-conflict.txt", "after conflict\n");
          pending.push(storeHead());
          await store.writeFile("last.txt", "last\n");
          pending.push(storeHead());

          const result = await landStoreCommitsWithReport(paths, { store });
          expect(result.landed).toEqual(
            pending.filter((sha) => sha !== conflicting),
          );
          expect(result.conflicts).toHaveLength(1);
          expect(result.conflicts[0]?.sha).toBe(conflicting);
          expect(result.conflicts[0]?.paths).toEqual([
            ".factory/artifacts/demo/notes.txt",
          ]);

          // The second chunk's abort must reset to the head where the first chunk
          // landed: exactly 200 commits past preLanding, still an ancestor of the
          // final head; an unchunked sequence would reset to preLanding instead.
          const reflog = gitIn(checkout, ["reflog", "--format=%gs"]).split(
            "\n",
          );
          const resetTargets = reflog
            .filter((line) => line.startsWith("reset: moving to "))
            .map((line) => line.slice("reset: moving to ".length));
          const chunkOneResets = resetTargets.filter(
            (target) =>
              gitIn(checkout, [
                "rev-list",
                "--count",
                `${preLanding}..${target}`,
              ]) === "200",
          );
          expect(chunkOneResets).toHaveLength(1);
          const [chunkOneTarget] = chunkOneResets;
          expect(chunkOneTarget).toBeDefined();
          if (!chunkOneTarget) {
            throw new Error("missing first-chunk reset target");
          }
          expect(
            gitIn(checkout, ["rev-list", "--count", `${chunkOneTarget}..HEAD`]),
          ).toBe("3");
          expect(
            gitIn(checkout, ["rev-list", "--count", `${preLanding}..HEAD`]),
          ).toBe("203");

          const goalDir = path.join(checkout, ".factory/artifacts/demo");
          for (let i = 1; i <= 200; i++) {
            const name = `f${String(i).padStart(3, "0")}.txt`;
            expect(
              fs.readFileSync(path.join(goalDir, "chunk", name), "utf8"),
            ).toBe(`chunk ${i}\n`);
          }
          expect(
            fs.readFileSync(path.join(goalDir, "after-chunk-one.txt"), "utf8"),
          ).toBe("after chunk one\n");
          expect(
            fs.readFileSync(path.join(goalDir, "after-conflict.txt"), "utf8"),
          ).toBe("after conflict\n");
          expect(fs.readFileSync(path.join(goalDir, "last.txt"), "utf8")).toBe(
            "last\n",
          );
          expect(fs.existsSync(path.join(goalDir, "notes.txt"))).toBe(false);
          expect(gitIn(checkout, ["status", "--porcelain"])).toBe("");
          expect(
            repo.git(["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"], {
              cwd: checkout,
              allowFail: true,
            }).code,
          ).not.toBe(0);

          const records = (await store.listRecords()).filter(
            (record) => record.step === STORE_PICK_STEP,
          );
          expect(records).toHaveLength(1);
          expect(records[0]?.commit).toBe(conflicting);
        } finally {
          repo.cleanup();
        }
      },
      240_000,
    );
  });
});
