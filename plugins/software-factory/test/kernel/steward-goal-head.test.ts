import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { canonicalPath } from "../../src/core/fs.js";
import { commitAll } from "../../src/core/git/commit.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { infraPath } from "../../src/kernel/infra.js";
import { judgeGoalHead, mergeTask } from "../../src/kernel/integrate.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  ensureTaskWorktree,
  goalHeadScratchRoot,
  integrationHead,
} from "../../src/kernel/worktree.js";
import { waitFor } from "../helpers/lease-process.js";
import { deriveState, task, within } from "./helpers.js";
import { cleanupProbe, makeProbe } from "./multirepo-landing-helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const aliases = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

/**
 * A gate that passes its tree once: the marker lives in the shared git dir, so
 * a second run on any tree fails. A judged tree that reuses its run stays
 * green; a re-gate turns red.
 */
const GATE_ONCE = {
  id: "once",
  command:
    'mark="$(git rev-parse --git-common-dir)/goal-head-ran"; test ! -e "$mark" && touch "$mark"',
};

/** A gate that fails its tree once: the first run is red, a re-gate is green. */
const GATE_RED_ONCE = {
  id: "red-once",
  command:
    'mark="$(git rev-parse --git-common-dir)/goal-head-ran-red"; test ! -e "$mark" && touch "$mark" && exit 1; exit 0',
};

/** The goal head's tree, as the gate record keys it. */
function headTreeOf(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  cwd: string,
): string {
  return repo.git(["rev-parse", "HEAD^{tree}"], { cwd }).stdout.trim();
}

/** The head's judgement for a tree, and the next wave end's reuse of it. */
async function judgedTwice(runtime: KernelRuntime) {
  const first = await judgeGoalHead(
    runtime,
    1,
    await runtime.store.listRecords(),
  );
  if (!first) throw new Error("the goal head was not judged");
  const again = await judgeGoalHead(
    runtime,
    1,
    await runtime.store.listRecords(),
  );
  if (!again) throw new Error("the reused judgement is missing");
  return { first, again };
}

/** A task branch ready to land, with its derived state. */
async function prepareTaskBranch(runtime: KernelRuntime, slug: string) {
  const file = task(slug, { scope: [`${slug}.txt`] });
  await runtime.store.writeTask(file);
  const ensured = await ensureTaskWorktree(runtime, file);
  if (ensured.error) throw new Error(ensured.error);
  fs.writeFileSync(path.join(ensured.path, `${slug}.txt`), `${slug}\n`, "utf8");
  if (!(await commitAll(runtime.repo, ensured.path, `${slug} work`))) {
    throw new Error("the task commit was not created");
  }
  const state = (await deriveState(runtime)).tasks[slug];
  if (!state) throw new Error(`task ${slug} did not derive`);
  return { file, state };
}

function registerReuse(): void {
  it("reuses the run that judged the head tree and gates a new head", async () => {
    const { repo, goal } = setupFlowRepo({ aliases, gates: [GATE_ONCE] });
    const checkout = goalCheckout(repo, goal);
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const { first, again } = await judgedTwice(runtime);
      expect(first.red).toEqual([]);
      expect(first.record.tree).toBe(headTreeOf(repo, checkout));
      expect(again.record.seq).toBe(first.record.seq);
      expect(again.red).toEqual([]);
      expect(
        (await runtime.store.listRecords()).filter(
          (record) => record.step === "goal-head",
        ),
      ).toHaveLength(1);

      // The head moves to a tree no run has judged: the gates run again and
      // the once-passing gate is red.
      fs.writeFileSync(path.join(checkout, "head.txt"), "head\n", "utf8");
      repo.git(["add", "head.txt"], { cwd: checkout });
      repo.git(["commit", "-m", "move the goal head"], { cwd: checkout });
      const moved = await judgeGoalHead(
        runtime,
        1,
        await runtime.store.listRecords(),
      );
      expect(moved?.record.tree).toBe(headTreeOf(repo, checkout));
      expect(moved?.record.seq).toBeGreaterThan(first.record.seq);
      expect(moved?.red.map((check) => check.name)).toEqual([GATE_ONCE.id]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerRedReuse(): void {
  it("reuses the run that judged the head tree red", async () => {
    const { repo, goal } = setupFlowRepo({ aliases, gates: [GATE_RED_ONCE] });
    const checkout = goalCheckout(repo, goal);
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const first = await judgeGoalHead(
        runtime,
        1,
        await runtime.store.listRecords(),
      );
      if (!first) throw new Error("the goal head was not judged");
      const again = await judgeGoalHead(
        runtime,
        2,
        await runtime.store.listRecords(),
      );
      if (!again) throw new Error("the reused judgement is missing");
      expect(first.record.tree).toBe(headTreeOf(repo, checkout));
      expect(first.red.map((check) => check.name)).toEqual([GATE_RED_ONCE.id]);
      expect(again.record.seq).toBe(first.record.seq);
      expect(again.red.map((check) => check.name)).toEqual([GATE_RED_ONCE.id]);
      expect(
        (await runtime.store.listRecords()).filter(
          (record) => record.step === "goal-head",
        ),
      ).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerInfra(): void {
  it("routes a gate that could not start through infra verdict without calling the head red", async () => {
    const { repo, goalDir, goal } = setupFlowRepo({
      aliases,
      gates: [{ id: "broken", command: "exit 127" }],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(
            infraPath(goalDir),
            "gates: []\nincident:\n  verdict: infra\n  handling: stop\n",
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: "broken gate is infra" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "infra" }), fallback: true },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const judged = await judgeGoalHead(
        runtime,
        1,
        await runtime.store.listRecords(),
      );
      expect(judged).toBeDefined();
      expect(judged!.red).toEqual([]);
      expect(judged!.record.ok).toBe(false);
      expect(judged!.record.checks?.[0]?.details).toMatchObject({
        kind: "infra",
      });

      // An infra run is no verdict: the next wave end gates the tree again.
      const rejudged = await judgeGoalHead(
        runtime,
        1,
        await runtime.store.listRecords(),
      );
      expect(rejudged!.record.seq).toBeGreaterThan(judged!.record.seq);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerConcurrentLanding(): void {
  it.skipIf(process.platform === "win32")(
    "lets a task land while judging the goal head, names the head judged, and judges a moved head on its own tree",
    async () => {
      const probe = makeProbe("factory-goal-head-concurrent-");
      const started = path.join(probe.dir, "started");
      const release = path.join(probe.dir, "release");
      const block = path.join(probe.dir, "block");
      const cwdLog = path.join(probe.dir, "cwd");
      fs.writeFileSync(block, "", "utf8");
      const gate = {
        id: "blocking",
        command:
          `if [ -f ${shellQuote(block)} ]; then ` +
          `rm -f ${shellQuote(block)}; ` +
          `printf '%s\\n' "$PWD" > ${shellQuote(cwdLog)}; ` +
          `touch ${shellQuote(started)}; ` +
          `while [ ! -f ${shellQuote(release)} ]; do sleep 0.05; done; ` +
          `fi`,
      };
      const { repo, goal } = setupFlowRepo({ aliases, gates: [gate] });
      let judging: ReturnType<typeof judgeGoalHead> | undefined;
      try {
        const runtime = await makeRuntime(repo, goal, {
          fake: new FakeHarness({ id: "fake" }),
        });
        const { file, state } = await prepareTaskBranch(runtime, "landed");
        const headBefore = await integrationHead(runtime);
        judging = judgeGoalHead(runtime, 1, await runtime.store.listRecords());
        await waitFor(
          () => (fs.existsSync(started) ? true : undefined),
          "the goal-head gate to start",
        );

        // A task lands while the goal-head gates are still running: it must
        // not wait for the goal-head gate run.
        await within(
          mergeTask(runtime, file, 1, state),
          10_000,
          "a task landing waited for the goal-head gate",
        );
        const headAfter = await integrationHead(runtime);
        expect(headAfter).not.toBe(headBefore);
        expect(fs.existsSync(release)).toBe(false);

        fs.writeFileSync(release, "", "utf8");
        const verdict = await judging;
        judging = undefined;
        const oldTree = repo
          .git(["rev-parse", `${headBefore}^{tree}`])
          .stdout.trim();
        const newTree = repo
          .git(["rev-parse", `${headAfter}^{tree}`])
          .stdout.trim();
        expect(verdict?.head).toBe(headBefore);
        expect(verdict?.heads).toEqual([headBefore]);
        expect(verdict?.record.commit).toBe(headBefore);
        expect(verdict?.record.tree).toBe(oldTree);
        expect(canonicalPath(fs.readFileSync(cwdLog, "utf8").trim())).toBe(
          canonicalPath(goalHeadScratchRoot(runtime)),
        );

        // The moved head gets its own verdict on its own tree, never the old
        // head's verdict.
        const moved = await judgeGoalHead(
          runtime,
          1,
          await runtime.store.listRecords(),
        );
        expect(moved?.head).toBe(headAfter);
        expect(moved?.heads).toEqual([headAfter]);
        expect(moved?.record.tree).toBe(newTree);
        expect(moved?.record.seq).not.toBe(verdict?.record.seq);
      } finally {
        fs.writeFileSync(release, "", "utf8");
        await judging?.catch(() => {});
        cleanupFlowRepo(repo);
        cleanupProbe(probe);
      }
    },
  );
}

describe("goal head gates", () => {
  registerReuse();

  registerRedReuse();

  registerInfra();

  registerConcurrentLanding();
});
