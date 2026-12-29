import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { git } from "../../src/core/git/exec.js";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { deltaBase, diffBase } from "../../src/kernel/diff-base.js";
import { makeTmp } from "../helpers/tmp.js";
import { commitIn } from "./base-sync-helpers.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  runTaskSteps,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

const KERNEL = { name: "Kernel Test", email: "kernel@test" };

/** The diff range a turn rendered, as the commit pair it names. */
function renderedRange(prompt: string): { base: string; head: string } {
  const match = /([0-9a-f]{40})\.\.([0-9a-f]{40})/.exec(prompt);
  if (!match) throw new Error(`no diff range in prompt:\n${prompt}`);
  return { base: match[1]!, head: match[2]! };
}

function changedFiles(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  cwd: string,
  base: string,
  head: string,
): string[] {
  return repo
    .git(["diff", "--name-only", base, head], { cwd })
    .stdout.split("\n")
    .filter(Boolean)
    .sort();
}

/** A turn's rendered range and the files it actually charges. */
interface SeenRange {
  base: string;
  files: string[];
  session?: string;
}

function captureRange(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  seen: SeenRange,
  verdict: Record<string, unknown>,
): FakeTurnHandler {
  return (req, ctx) => {
    const { base, head } = renderedRange(promptWithFolder(req));
    seen.base = base;
    seen.files = changedFiles(repo, req.cwd!, base, head);
    seen.session = req.session?.id;
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        changeSummary: "review range",
        ...verdict,
      }),
    );
    return fakeTurnResult(req);
  };
}

describe("the shared diff base", () => {
  it("keeps the recorded base and delta on unrelated histories", async () => {
    const root = makeTmp("factory-diff-base-test-");
    await git(root, ["init", "-b", "main"]);
    await git(root, ["config", "user.email", "test@example.com"]);
    await git(root, ["config", "user.name", "Test User"]);
    fs.writeFileSync(path.join(root, "base.txt"), "base\n");
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "base"]);
    const base = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();

    await git(root, ["checkout", "-b", "task"]);
    fs.writeFileSync(path.join(root, "task.txt"), "task\n");
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "task"]);
    const delta = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();

    await git(root, ["checkout", "--orphan", "other"]);
    await git(root, ["rm", "-rf", "."]);
    fs.writeFileSync(path.join(root, "other.txt"), "other\n");
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "unrelated root"]);
    await git(root, ["checkout", "task"]);

    expect(await diffBase(root, base, "other")).toBe(base);
    expect(await deltaBase(root, delta, "other")).toBe(delta);
  });

  it("keeps the delta only while no sync landed after it", async () => {
    const root = makeTmp("factory-diff-base-sync-test-");
    await git(root, ["init", "-b", "main"]);
    await git(root, ["config", "user.email", "test@example.com"]);
    await git(root, ["config", "user.name", "Test User"]);
    fs.writeFileSync(path.join(root, "base.txt"), "base\n");
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "base"]);
    const start = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();

    await git(root, ["checkout", "-b", "task"]);
    fs.writeFileSync(path.join(root, "mine.txt"), "v1\n");
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "mine"]);
    const delta = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();

    // The goal head moves but the branch has not absorbed it: the delta was
    // cut from the merge base, so it still owns its range.
    await git(root, ["checkout", "main"]);
    fs.writeFileSync(path.join(root, "sibling.txt"), "sibling\n");
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "sibling"]);
    const sibling = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();
    await git(root, ["checkout", "task"]);
    expect(await deltaBase(root, delta, "main")).toBe(delta);
    expect(await diffBase(root, start, "main")).toBe(start);

    // A sync merges the head into the branch after the delta: both ranges
    // move to the merge base, whose tree holds the sibling.
    await git(root, ["merge", "--no-edit", "main"]);
    expect(await deltaBase(root, delta, "main")).toBe(sibling);
    expect(await diffBase(root, start, "main")).toBe(sibling);
  });
});

describe("the acceptance range judges only the task's own changes", () => {
  it("leaves a sibling's merged file out of a first review", async () => {
    const { repo, goal } = setupFlowRepo({ identity: KERNEL });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const checkout = goalCheckout(repo, goal);
      const alpha = task("alpha", { scope: ["alpha.txt"] });
      await writeTask(runtime, alpha);

      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n", "utf8");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "alpha implemented",
            changeSummary: "add alpha.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, alpha, ["implement"]);

      // A sibling task lands after alpha's branch was cut: the review turn's
      // pre-turn sync merges it into the branch.
      const goalHead = commitIn(
        repo,
        checkout,
        "sibling.txt",
        "sibling\n",
        "factory: merge sibling task",
      );

      const seen: SeenRange = { base: "", files: [] };
      harness.script(
        captureRange(repo, seen, {
          summary: "alpha approved",
          verdict: "approve",
        }),
        { when: whenTurn({ step: "review" }) },
      );
      await runTaskSteps(runtime, alpha, ["review"]);

      expect(seen.files).toEqual(["alpha.txt"]);
      expect(seen.base).toBe(goalHead);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("leaves a sibling's merged file out of a resumed review's delta", async () => {
    const { repo, goal } = setupFlowRepo({ identity: KERNEL });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const checkout = goalCheckout(repo, goal);
      const alpha = task("alpha", { scope: ["alpha.txt"] });
      await writeTask(runtime, alpha);

      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "v1\n", "utf8");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "alpha v1",
            changeSummary: "add alpha.txt v1",
          }),
        );
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, alpha, ["implement"]);

      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "alpha needs v2",
              verdict: "changes",
              changeSummary: "request v2",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "review" }) },
      );
      await runTaskSteps(runtime, alpha, ["review"]);
      const roundOne = (await runtime.store.listRecords())
        .filter((record) => record.slug === "alpha" && record.step === "review")
        .sort((a, b) => a.seq - b.seq)
        .at(-1)!;
      expect(roundOne.session).toBeDefined();
      expect(roundOne.commit).toBeDefined();

      // The goal head moves after round one; the fix turn's sync merges it.
      const goalHead = commitIn(
        repo,
        checkout,
        "sibling.txt",
        "sibling\n",
        "factory: merge sibling task",
      );

      harness.script(
        (req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "v2\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "alpha v2",
              changeSummary: "update alpha.txt v2",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }) },
      );
      await runTaskSteps(runtime, alpha, ["implement"]);

      const seen: SeenRange = { base: "", files: [] };
      harness.script(
        captureRange(repo, seen, { summary: "approved", verdict: "approve" }),
        { when: whenTurn({ step: "review" }) },
      );
      await runTaskSteps(runtime, alpha, ["review"]);

      // The round is a resumed session, so the delta rule chose this base.
      expect(seen.session).toBe(roundOne.session!.id);
      expect(seen.files).toEqual(["alpha.txt"]);
      expect(seen.base).toBe(goalHead);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("keeps a resumed review's delta while the goal head stayed put", async () => {
    const { repo, goal } = setupFlowRepo({ identity: KERNEL });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const alpha = task("alpha", { scope: ["alpha.txt"] });
      await writeTask(runtime, alpha);

      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "v1\n", "utf8");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "alpha v1",
            changeSummary: "add alpha.txt v1",
          }),
        );
        return fakeTurnResult(req);
      });
      await runTaskSteps(runtime, alpha, ["implement"]);

      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "alpha needs v2",
              verdict: "changes",
              changeSummary: "request v2",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "review" }) },
      );
      await runTaskSteps(runtime, alpha, ["review"]);
      const roundOne = (await runtime.store.listRecords())
        .filter((record) => record.slug === "alpha" && record.step === "review")
        .sort((a, b) => a.seq - b.seq)
        .at(-1)!;

      harness.script(
        (req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "v2\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "alpha v2",
              changeSummary: "update alpha.txt v2",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }) },
      );
      await runTaskSteps(runtime, alpha, ["implement"]);

      const seen: SeenRange = { base: "", files: [] };
      harness.script(
        captureRange(repo, seen, { summary: "approved", verdict: "approve" }),
        { when: whenTurn({ step: "review" }) },
      );
      await runTaskSteps(runtime, alpha, ["review"]);

      expect(seen.session).toBe(roundOne.session!.id);
      expect(seen.base).toBe(roundOne.commit!);
      expect(seen.files).toEqual(["alpha.txt"]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
