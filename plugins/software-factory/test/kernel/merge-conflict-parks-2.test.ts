import { describe, expect, it } from "bun:test";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { runSteward } from "../../src/kernel/steward/run.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { cause, task } from "./helpers.js";
import {
  commitAlphaConflict,
  gatedRepo,
  recordsOf,
  scriptStewardResolve,
  stateOf,
  stewardTurns,
} from "./merge-conflict-parks-helpers.js";
import { landIntegrationChange } from "./merge-conflict-steward-helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";

/**
 * alpha amended past a revision-0 park, then conflicted at revision 1; beta's
 * revision-0 park lands after that conflict in the store. revisionStart must
 * read alpha's own records, or beta's park starts the scan past the merge.
 */
async function amendedConflictPart1(
  repo: TmpRepo,
  goal: string,
  checkout: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  harness.script(scriptStewardResolve("steward-resolved"), {
    when: whenTurn({ step: "steward" }),
  });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const alpha = task("alpha", { revision: 1, scope: ["conflict.txt"] });
  await writeTask(runtime, alpha);
  await writeTask(runtime, task("beta", { scope: ["clean.txt"] }));
  const ensured = await ensureTaskWorktree(runtime, alpha);
  commitAlphaConflict(repo, ensured.path);
  landIntegrationChange(repo, checkout);
  await runtime.store.appendRecord(
    scriptMeta(1, "park", { slug: "alpha", round: 1, revision: 0 }),
    { ok: true, cause: cause("stalled: prior revision") },
  );
  await runtime.store.appendRecord(
    scriptMeta(1, "merge", { slug: "alpha", round: 1, revision: 1 }),
    { ok: false, cause: cause("conflict: conflict.txt") },
  );
  await runtime.store.appendRecord(
    scriptMeta(1, "park", { slug: "beta", round: 1, revision: 0 }),
    { ok: true, cause: cause("stalled: beta") },
  );
  return { runtime, repo };
}

async function amendedConflictPart2(scope: {
  runtime: KernelRuntime;
  repo: TmpRepo;
}) {
  await runSteward(scope.runtime, 1);
  const records = await recordsOf(scope);
  const parks = records
    .filter((r) => r.slug === "alpha" && r.step === "park")
    .sort((a, b) => a.seq - b.seq);
  expect(parks.at(-1)?.cause).toEqual(cause("conflict: conflict.txt"));
  expect(stewardTurns(records).map((r) => r.slug)).toEqual(["alpha"]);
  const state = await stateOf(scope);
  expect(state.tasks.alpha!.status).toBe("merged");
  expect(
    scope.repo.git(["show", "factory/demo:conflict.txt"]).stdout.trim(),
  ).toBe("steward-resolved");
}

/**
 * Like amendedConflictPart1, but the first steward turn is stopped by a quota
 * outage. The runtime waits and retries, recording each sleep, and the retry
 * resolves the conflict.
 */
async function stewardOutagePart1(
  repo: TmpRepo,
  goal: string,
  checkout: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  harness.script(
    (req) =>
      fakeTurnResult(req, {
        stop: { kind: "infra", cause: "auth", details: "token outage" },
      }),
    { when: whenTurn({ step: "steward" }) },
  );
  harness.script(
    (req) =>
      fakeTurnResult(req, {
        stop: { kind: "infra", cause: "auth", details: "token outage" },
      }),
    { when: whenTurn({ step: "steward" }) },
  );
  harness.script(
    (req) =>
      fakeTurnResult(req, {
        stop: { kind: "infra", cause: "auth", details: "token outage" },
      }),
    { when: whenTurn({ step: "steward" }) },
  );
  harness.script(scriptStewardResolve("steward-resolved"), {
    when: whenTurn({ step: "steward" }),
  });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const sleeps: number[] = [];
  runtime.configs.run.onInfra = "wait-and-retry";
  runtime.sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  const alpha = task("alpha", { revision: 1, scope: ["conflict.txt"] });
  await writeTask(runtime, alpha);
  await writeTask(runtime, task("beta", { scope: ["clean.txt"] }));
  const ensured = await ensureTaskWorktree(runtime, alpha);
  commitAlphaConflict(repo, ensured.path);
  landIntegrationChange(repo, checkout);
  await runtime.store.appendRecord(
    scriptMeta(1, "park", { slug: "alpha", round: 1, revision: 0 }),
    { ok: true, cause: cause("stalled: prior revision") },
  );
  await runtime.store.appendRecord(
    scriptMeta(1, "merge", { slug: "alpha", round: 1, revision: 1 }),
    { ok: false, cause: cause("conflict: conflict.txt") },
  );
  await runtime.store.appendRecord(
    scriptMeta(1, "park", { slug: "beta", round: 1, revision: 0 }),
    { ok: true, cause: cause("stalled: beta") },
  );
  return { runtime, sleeps };
}

function registerStewardOutage(): void {
  it("waits out an auth outage, then retries the steward turn", async () => {
    const { repo, goal } = gatedRepo();
    const checkout = goalCheckout(repo, goal);
    try {
      const { runtime, sleeps } = await stewardOutagePart1(
        repo,
        goal,
        checkout,
      );
      await runSteward(runtime, 1);
      expect(sleeps.length).toBeGreaterThan(0);
      const records = await recordsOf({ runtime });
      const turns = stewardTurns(records);
      expect(turns.at(-1)!.outcome?.status).toBe("done");
      for (const turn of turns.slice(0, -1)) {
        expect(turn.stop).toEqual({
          kind: "infra",
          cause: "auth",
          details: "token outage",
        });
        expect(turn.outcome).toBeUndefined();
      }
      const state = await stateOf({ runtime });
      expect(state.tasks.alpha!.status).toBe("merged");
      expect(
        repo.git(["show", "factory/demo:conflict.txt"]).stdout.trim(),
      ).toBe("steward-resolved");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 240_000);
}

function registerAmendedConflict(): void {
  it("parks an amended task when another task parks after its conflict", async () => {
    const { repo, goal } = gatedRepo();
    const checkout = goalCheckout(repo, goal);
    try {
      const scope = await amendedConflictPart1(repo, goal, checkout);
      await amendedConflictPart2(scope);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

describe("merge-conflict-parks", () => {
  registerAmendedConflict();

  registerStewardOutage();
});
