import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { scriptMeta } from "../../src/kernel/record.js";
import {
  ARCHITECT_REASONS,
  type ArchitectReason,
  type RecordEnd,
} from "../../src/kernel/types.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { boundaryFixture, type Fixture } from "./boundary-gate-helpers.js";
import { reviewed } from "./plan-review-fixtures.js";
import { cleanupFlowRepo, whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const EMPTY_FINDINGS = { technical: [], planNotes: [] };

/** A fixture whose flow is architect, codereview, pm. */
async function reviewFixture(): Promise<Fixture> {
  const fx = await boundaryFixture({ tasks: [] });
  fx.runtime.configs.process.architecture = {
    ...fx.runtime.configs.process.architecture,
    flows: [
      {
        when: [...ARCHITECT_REASONS],
        steps: [
          { id: "architect" },
          {
            id: "codereview",
            prompt: "codereview",
            alias: "architect",
            session: "architect",
            deliverable: "code review findings",
          },
          { id: "pm" },
        ],
      },
    ],
  };
  return fx;
}

/** Runs one scripted consult. */
async function consult(
  fx: Fixture,
  {
    launchReason = "relaunch",
    steer,
  }: { launchReason?: ArchitectReason; steer?: string | undefined } = {},
) {
  const planPath = path.join(fx.runtime.store.goalDir, "plan.md");
  fx.harness.script(
    (req, ctx) => {
      fs.appendFileSync(planPath, "\n## consult\n", "utf8");
      ctx.writeOutcome(
        outcome({
          summary: "planned",
          decision: "continue",
          ...(steer ? { forward: [`steer ${steer}: noted`] } : {}),
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  fx.harness.script(
    (req, ctx) => {
      ctx.writeOutcome(reviewed("reviewed the merged code", EMPTY_FINDINGS));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "codereview" }) },
  );
  fx.harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
  return runBoundary(fx.runtime, { relaunch: false, launchReason });
}

function stepCalls(fx: Fixture, step: string): number {
  return fx.harness.calls.filter((call) => fakeTurnIdentity(call).step === step)
    .length;
}

async function skipRecords(fx: Fixture) {
  return (await fx.runtime.store.listRecords()).filter(
    (record) => record.step === "codereview-skip",
  );
}

function head(repo: TmpRepo): string {
  return repo.git(["rev-parse", "HEAD"]).stdout;
}

function commitFile(repo: TmpRepo, name: string): string {
  repo.writeFile(name, `${name}\n`);
  repo.git(["add", name]);
  repo.git(["commit", "-m", `factory: merge ${name}`]);
  return head(repo);
}

/** A commit no branch holds: planned or rewritten away, never published. */
function sideCommit(repo: TmpRepo): string {
  const tree = repo.git(["rev-parse", "HEAD^{tree}"]).stdout;
  return repo.git(["commit-tree", tree, "-m", "side"]).stdout;
}

async function seedBaseline(fx: Fixture, base = head(fx.repo)): Promise<void> {
  await fx.runtime.store.appendRecord(
    { ...scriptMeta(0, "baseline"), base },
    { ok: true, checks: [] },
  );
}

async function seedReview(
  fx: Fixture,
  status: "done" | "failed" = "done",
  prompt = "codereview",
): Promise<void> {
  const turn = await fx.runtime.store.startRecord({
    iteration: 1,
    step: "codereview",
    round: 1,
    actor: "agent",
    architect: "main",
    alias: "architect",
    prompt,
    model: { id: "fake" },
  });
  await turn.finish({
    stop: { kind: "done" },
    outcome: outcome({
      status,
      summary: "review turn",
      planReview: EMPTY_FINDINGS,
    }),
  });
}

function mergeMeta() {
  return scriptMeta(1, "merge", { slug: "alpha", architect: "main" });
}

async function seedMerge(fx: Fixture, end: RecordEnd): Promise<void> {
  await fx.runtime.store.appendRecord(mergeMeta(), end);
}

/**
 * Opens a merge that planned a child of HEAD; `publish` moves the integration
 * ref to it. Without `journaled` the record carries no ref moves (legacy).
 */
async function startPlannedMerge(fx: Fixture, journaled = true) {
  const from = head(fx.repo);
  const tree = fx.repo.git(["rev-parse", "HEAD^{tree}"]).stdout;
  const to = fx.repo.git([
    "commit-tree",
    tree,
    "-p",
    from,
    "-m",
    "plan",
  ]).stdout;
  const ref = `refs/heads/${fx.runtime.paths.integrationBranch}`;
  const turn = await fx.runtime.store.startRecord({
    ...mergeMeta(),
    commit: to,
    ...(journaled
      ? { refMoves: [{ repoRoot: fx.repo.dir, ref, from, to }] }
      : {}),
  });
  return { turn, to, publish: () => fx.repo.git(["update-ref", ref, to]) };
}

/** A crash-closed merge, reviewed, and only then published. */
async function publishCrashedAfterReview(
  fx: Fixture,
  journaled: boolean,
): Promise<void> {
  await seedBaseline(fx);
  const merge = await startPlannedMerge(fx, journaled);
  await merge.turn.finish({
    ok: false,
    stop: { kind: "infra", cause: "crash" },
  });
  await seedReview(fx);
  merge.publish();
}

interface Case {
  name: string;
  seed: (fx: Fixture, sibling: TmpRepo) => Promise<void>;
  launchReason?: ArchitectReason;
  /** An operator steer pending at the consult. */
  steer?: string;
}

const skips: (Case & { since: string })[] = [
  {
    name: "nothing landed since goal start",
    seed: (fx) => seedBaseline(fx),
    since: "goal start",
  },
  {
    name: "a failed review and nothing landed",
    seed: async (fx) => {
      await seedBaseline(fx);
      await seedReview(fx, "failed");
    },
    since: "goal start",
  },
  {
    name: "a merge that failed before planning a commit",
    seed: async (fx) => {
      await seedBaseline(fx);
      await seedMerge(fx, {
        ok: false,
        cause: { kind: "conflict", detail: "conflict" },
      });
    },
    since: "goal start",
  },
  {
    name: "a landing the last successful review covered",
    seed: async (fx) => {
      await seedBaseline(fx);
      await seedMerge(fx, { ok: true, commit: commitFile(fx.repo, "alpha") });
      await seedReview(fx);
    },
    since: "the last successful codereview",
  },
  {
    name: "a reviewed landing in a sibling repo",
    seed: async (fx, sibling) => {
      await seedBaseline(fx);
      await seedMerge(fx, { ok: true, commit: commitFile(sibling, "beta") });
      await seedReview(fx);
    },
    since: "the last successful codereview",
  },
  {
    name: "a crashed merge rolled back before the last review",
    seed: async (fx) => {
      await seedBaseline(fx);
      await seedMerge(fx, {
        ok: false,
        stop: { kind: "infra", cause: "crash" },
        commit: sideCommit(fx.repo),
        refMoves: [],
      });
      await seedReview(fx);
    },
    since: "the last successful codereview",
  },
  {
    name: "a crashed merge whose task landed before the last review",
    seed: async (fx) => {
      await seedBaseline(fx);
      const merge = await startPlannedMerge(fx);
      await merge.turn.finish({
        ok: false,
        stop: { kind: "infra", cause: "crash" },
      });
      merge.publish();
      await seedMerge(fx, { ok: true, commit: merge.to });
      await seedReview(fx);
    },
    since: "the last successful codereview",
  },
];

const runs: Case[] = [
  {
    name: "a landing and no successful review",
    seed: async (fx) => {
      await seedBaseline(fx);
      await seedReview(fx, "failed");
      await seedMerge(fx, { ok: true, commit: head(fx.repo) });
    },
  },
  {
    name: "a landing after the last review, later reverted",
    seed: async (fx) => {
      await seedBaseline(fx);
      await seedReview(fx);
      const landed = commitFile(fx.repo, "alpha");
      fx.repo.git(["revert", "--no-edit", landed]);
      await seedMerge(fx, { ok: true, commit: landed });
    },
  },
  {
    name: "a landing followed only by another prompt's turn",
    seed: async (fx) => {
      await seedBaseline(fx);
      await seedMerge(fx, { ok: true, commit: head(fx.repo) });
      await seedReview(fx, "done", "pack-preparer");
    },
  },
  {
    name: "an open merge record",
    seed: async (fx) => {
      await seedBaseline(fx);
      await seedReview(fx);
      await fx.runtime.store.startRecord({
        ...mergeMeta(),
        commit: sideCommit(fx.repo),
      });
    },
  },
  {
    name: "a crashed merge closed without publishing",
    seed: async (fx) => {
      await seedBaseline(fx);
      await seedReview(fx);
      await seedMerge(fx, {
        ok: false,
        stop: { kind: "infra", cause: "crash" },
        commit: sideCommit(fx.repo),
        refMoves: [],
      });
    },
  },
  {
    name: "an operator steer",
    seed: (fx) => seedBaseline(fx),
    steer: "s1",
  },
  {
    name: "a steer launch",
    seed: (fx) => seedBaseline(fx),
    launchReason: "steer",
  },
  { name: "no recorded baseline", seed: async () => {} },
  {
    name: "an unknown baseline commit",
    seed: (fx) => seedBaseline(fx, "f".repeat(40)),
  },
  {
    name: "a goal start off the integration branch",
    seed: (fx) => seedBaseline(fx, sideCommit(fx.repo)),
  },
  {
    name: "a reviewed landing no longer on the integration branch",
    seed: async (fx) => {
      await seedBaseline(fx);
      await seedMerge(fx, { ok: true, commit: sideCommit(fx.repo) });
      await seedReview(fx);
    },
  },
  {
    name: "a merge open during the last review, published after it",
    seed: async (fx) => {
      await seedBaseline(fx);
      const merge = await startPlannedMerge(fx);
      await seedReview(fx);
      merge.publish();
    },
  },
  {
    name: "a merge in flight during the last review, sealed after it",
    seed: async (fx) => {
      await seedBaseline(fx);
      const merge = await startPlannedMerge(fx);
      await seedReview(fx);
      merge.publish();
      // Record stamps have millisecond resolution.
      await Bun.sleep(2);
      await merge.turn.finish({ ok: true });
    },
  },
  {
    name: "a journaled crash move published after the last review",
    seed: (fx) => publishCrashedAfterReview(fx, true),
  },
  {
    name: "a legacy crashed merge published after the last review",
    seed: (fx) => publishCrashedAfterReview(fx, false),
  },
];

/** Seeds `row` on a two-repo goal, consults once and asserts on the result. */
async function consultCase(
  row: Case,
  assert: (fx: Fixture) => Promise<void>,
): Promise<void> {
  const fx = await reviewFixture();
  const sibling = createTmpRepo();
  fx.runtime.repoPaths = [
    fx.runtime.paths,
    {
      ...fx.runtime.paths,
      repoRoot: sibling.dir,
      worktreeRoot: sibling.dir,
      goalCheckout: sibling.dir,
    },
  ];
  try {
    await row.seed(fx, sibling);
    if (row.steer) {
      await postSteer(
        fx.runtime.store,
        row.steer,
        "---\nurgent: true\n---\nReview the merged code.\n",
      );
    }
    const boundary = await consult(fx, row);
    expect(boundary.stop).toBeUndefined();
    expect(stepCalls(fx, "pm")).toBe(1);
    await assert(fx);
  } finally {
    cleanupFlowRepo(sibling);
    cleanupFlowRepo(fx.repo);
  }
}

describe("codereview skip rule", () => {
  for (const row of skips) {
    it(`skips the review on ${row.name}`, async () => {
      await consultCase(row, async (fx) => {
        expect(stepCalls(fx, "codereview")).toBe(0);
        const records = await skipRecords(fx);
        expect(records).toHaveLength(1);
        expect(records[0]?.cause?.detail).toContain(
          `no task landing since ${row.since}`,
        );
      });
    }, 120_000);
  }

  for (const row of runs) {
    it(`runs the review on ${row.name}`, async () => {
      await consultCase(row, async (fx) => {
        expect(stepCalls(fx, "codereview")).toBe(1);
        expect(await skipRecords(fx)).toHaveLength(0);
      });
    }, 120_000);
  }

  it("skips the consult after the one that reviewed a landing", async () => {
    const fx = await reviewFixture();
    try {
      await seedBaseline(fx);
      await seedMerge(fx, { ok: true, commit: commitFile(fx.repo, "alpha") });

      await consult(fx);
      expect(stepCalls(fx, "codereview")).toBe(1);

      await consult(fx);
      expect(stepCalls(fx, "codereview")).toBe(1);
      expect(await skipRecords(fx)).toHaveLength(1);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);
});
