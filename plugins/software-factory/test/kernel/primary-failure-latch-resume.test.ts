import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { SessionRef, TurnRequest } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { task } from "./helpers.js";
import {
  approveReview,
  effortNotFoundStop,
} from "./primary-failure-latch-helpers.js";
import {
  cleanupFlowRepo,
  type FlowRepoOptions,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const ALIASES: NonNullable<FlowRepoOptions["aliases"]> = {
  architect: { harness: "b", model: "mb-arch" },
  pm: { harness: "b", model: "mb-pm" },
  digest: { harness: "b", model: "mb-digest" },
  reviewer: { harness: "b", model: "mb-review" },
  steward: { harness: "b", model: "mb-steward" },
  "plan-checker": { harness: "b", model: "mb-check" },
  intent: { harness: "b", model: "mb-intent" },
  "plan-reviewer": { harness: "b", model: "mb-plan-review" },
  "pack-preparer": { harness: "b", model: "mb-pack-prep" },
  implementer: {
    harness: "a",
    model: "ma",
    fallbacks: [{ harness: "b", model: "mb" }],
  },
};

function writeSlugFile(
  req: TurnRequest,
  ctx: { writeOutcome(v: unknown): void },
  content: string,
  summary: string,
) {
  const name = `${path.basename(req.cwd!)}.txt`;
  fs.writeFileSync(path.join(req.cwd!, name), content, "utf8");
  ctx.writeOutcome(
    outcome({
      ending: { ending: "integrate" },
      summary,
      changeSummary: summary,
    }),
  );
  return fakeTurnResult(req);
}

async function resumedRoundSameLaunchKeepsSessionHarness(): Promise<void> {
  const { repo, goal } = setupFlowRepo({
    limits: { infraRetrySeconds: 3600 },
    aliases: ALIASES,
  });
  try {
    const a = new FakeHarness({ id: "a" });
    const b = new FakeHarness({ id: "b" });
    // Dispatch 1: alpha r1 succeeds on `a` (creates session on `a`), review asks
    // for changes, and r2 cancels before running so alpha waits at round 2.
    a.script((req, ctx) => writeSlugFile(req, ctx, "v1\n", "alpha v1"), {
      when: whenTurn({ slug: "alpha", step: "implement" }),
    });
    a.script((req) => fakeTurnResult(req, { stop: { kind: "cancelled" } }), {
      when: whenTurn({ slug: "alpha", step: "implement" }),
    });
    b.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "needs fix",
            verdict: "changes",
            changeSummary: "request fix",
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug: "alpha", step: "review" }) },
    );

    const runtime = await makeRuntime(repo, goal, { a, b });
    await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
    const res1 = await runDispatch(runtime, { ...noBound, iteration: 1 });
    expect(res1.reason).toBe("cancelled");
    const implR1 = (await runtime.store.listRecords()).find(
      (r) =>
        r.slug === "alpha" && r.step === "implement" && r.stop?.kind === "done",
    )!;
    expect(implR1.session?.harness).toBe("a");

    // Latch `a` on the SAME runtime BEFORE Dispatch 2 resolves `alpha` r2.
    a.script(effortNotFoundStop, {
      when: whenTurn({ slug: "sibling-fail", step: "implement" }),
    });
    b.script(
      (req, ctx) => writeSlugFile(req, ctx, "done\n", "sibling-fail fallback"),
      { when: whenTurn({ slug: "sibling-fail", step: "implement" }) },
    );
    await runAgentTurn(runtime, {
      target: resolveTurn(runtime, "implementer", "implementer"),
      cwd: repo.dir,
      meta: {
        iteration: 2,
        slug: "sibling-fail",
        step: "implement",
        round: 1,
      },
      vars: {
        task_path: "/g/tasks/sibling-fail.md",
        report_path: "",
        front_pack: "",
        worktree: repo.dir,
        resume_note: "",
        setup_command: "none",
        gate_commands: "none",
        base_gates: "not recorded",
        findings: "",
      },
      expectation: "any",
    });
    expect(runtime.failedTiers?.size).toBe(1);

    // Dispatch 2 on the SAME runtime: `alpha` r2 resolves AFTER `a` is latched
    // and still keeps `a` (owning its session), while `zz-fresh` skips `a`.
    a.script(
      (req, ctx) => {
        expect(req.session?.id).toBe(implR1.session?.id);
        expect(req.session?.harness).toBe("a");
        return writeSlugFile(req, ctx, "v2\n", "alpha v2");
      },
      { when: whenTurn({ slug: "alpha", step: "implement" }) },
    );
    b.script(
      (req, ctx) => writeSlugFile(req, ctx, "done\n", "zz-fresh fallback"),
      { when: whenTurn({ slug: "zz-fresh", step: "implement" }) },
    );
    approveReview(b);

    await writeTask(runtime, task("zz-fresh", { scope: ["zz-fresh.txt"] }));
    const res2 = await runDispatch(runtime, { ...noBound, iteration: 2 });
    expect(res2.reason).toBe("boundary");

    const records = await runtime.store.listRecords();
    const alphaImpl = records
      .filter(
        (r) =>
          r.slug === "alpha" &&
          r.step === "implement" &&
          r.stop?.kind === "done",
      )
      .sort((x, y) => x.seq - y.seq);
    expect(alphaImpl).toHaveLength(2);
    expect(alphaImpl[1]!.session?.id).toBe(implR1.session?.id);
    expect(alphaImpl[1]!.session?.harness).toBe("a");
    expect(records.some((r) => r.step === "resume-fallback")).toBe(false);
    // `a` ran: alpha r1, alpha r2 (cancelled), sibling-fail (latched), alpha r2 (resumed). Never called for zz-fresh.
    expect(a.calls).toHaveLength(4);
    expect(path.basename(a.calls[3]!.cwd)).toBe("alpha");
    expect(a.calls[3]!.session?.id).toBe(implR1.session?.id);
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function resumedRoundAcrossFreshLaunch(): Promise<void> {
  const { repo, goal } = setupFlowRepo({
    limits: { infraRetrySeconds: 3600 },
    aliases: ALIASES,
  });
  try {
    // Launch 1: alpha r1 fails on `a` -> falls back to `b` (`b` owns alpha's session), review rejects.
    const a1 = new FakeHarness({ id: "a" });
    const b1 = new FakeHarness({ id: "b" });
    a1.script(effortNotFoundStop, {
      when: whenTurn({ slug: "alpha", step: "implement" }),
    });
    b1.script((req, ctx) => writeSlugFile(req, ctx, "v1\n", "alpha v1 on b"), {
      when: whenTurn({ slug: "alpha", step: "implement" }),
    });
    b1.script((req) => fakeTurnResult(req, { stop: { kind: "cancelled" } }), {
      when: whenTurn({ slug: "alpha", step: "implement" }),
    });
    b1.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "needs fix",
            verdict: "changes",
            changeSummary: "request fix",
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug: "alpha", step: "review" }) },
    );
    const runtime1 = await makeRuntime(repo, goal, { a: a1, b: b1 });
    await writeTask(runtime1, task("alpha", { scope: ["alpha.txt"] }));
    const res1 = await runDispatch(runtime1, { ...noBound, iteration: 1 });
    expect(res1.reason).toBe("cancelled");
    const records1 = await runtime1.store.listRecords();
    const implR1 = records1.find(
      (r) => r.slug === "alpha" && r.step === "implement" && r.endedAt,
    )!;
    expect(implR1.session?.harness).toBe("b");

    // Launch 2: fresh KernelRuntime (empty failedTiers), so `a` is live again. alpha r2 stays on `b`,
    // the leg holding its session; beta's first turn follows alias order and starts on `a`.
    const a2 = new FakeHarness({ id: "a" });
    const b2 = new FakeHarness({ id: "b" });
    b2.script(
      (req, ctx) => {
        expect(req.session?.id).toBe(implR1.session?.id);
        return writeSlugFile(req, ctx, "v2\n", "alpha v2 on b");
      },
      { when: whenTurn({ slug: "alpha", step: "implement" }) },
    );
    a2.script(
      (req, ctx) => writeSlugFile(req, ctx, "done\n", "beta on primary"),
      { when: whenTurn({ slug: "beta", step: "implement" }) },
    );
    approveReview(b2);

    const runtime2: KernelRuntime = await makeRuntime(repo, goal, {
      a: a2,
      b: b2,
    });
    await writeTask(runtime2, task("beta", { scope: ["beta.txt"] }));
    const res2 = await runDispatch(runtime2, { ...noBound, iteration: 2 });
    expect(res2.reason).toBe("boundary");

    const records2 = await runtime2.store.listRecords();
    const alphaImpls = records2
      .filter(
        (r) =>
          r.slug === "alpha" &&
          r.step === "implement" &&
          r.stop?.kind === "done",
      )
      .sort((x, y) => x.seq - y.seq);
    expect(alphaImpls).toHaveLength(2);
    expect(alphaImpls[1]!.session?.id).toBe(implR1.session?.id);
    expect(a2.calls).toHaveLength(1);
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function preResolvedTargetKeepsSessionAfterConcurrentLatch(): Promise<void> {
  const { repo, goal } = setupFlowRepo({
    semaphores: [{ name: "overall", max: 2 }],
    limits: { overallSemaphore: "overall", infraRetrySeconds: 3600 },
    aliases: ALIASES,
  });
  try {
    const a = new FakeHarness({ id: "a" });
    const b = new FakeHarness({ id: "b" });
    const runtime = await makeRuntime(repo, goal, { a, b });
    const preResolved = resolveTurn(runtime, "implementer", "implementer");
    expect(preResolved.tiers.map((t) => t.harness.id)).toEqual(["a", "b"]);

    const vars = {
      task_path: "/g/tasks/alpha.md",
      report_path: "",
      front_pack: "",
      worktree: repo.dir,
      resume_note: "",
      setup_command: "none",
      gate_commands: "none",
      base_gates: "not recorded",
      findings: "",
    };

    // Another turn latches `a` after `preResolved` already resolved `[a, b]`.
    a.script(effortNotFoundStop);
    b.script((req, ctx) => writeSlugFile(req, ctx, "b\n", "sibling fallback"));
    await runAgentTurn(runtime, {
      target: resolveTurn(runtime, "implementer", "implementer"),
      cwd: repo.dir,
      meta: { iteration: 1, slug: "aa-fail", step: "implement", round: 1 },
      vars,
      expectation: "any",
    });
    expect(runtime.failedTiers?.size).toBe(1);

    // Resuming a prior `a` session with the pre-resolved target must keep `a`.
    const priorSession: SessionRef = {
      harness: "a",
      id: "prior-a-session",
      cwd: repo.dir,
      model: { id: "ma" },
      lastRequestStartedAt: new Date().toISOString(),
      retentionTier: "short",
      compacted: false,
    };
    a.script((req, ctx) => {
      expect(req.session?.id).toBe("prior-a-session");
      return writeSlugFile(req, ctx, "a\n", "resumed on a");
    });
    const resumed = await runAgentTurn(runtime, {
      target: preResolved,
      cwd: repo.dir,
      meta: { iteration: 1, slug: "alpha", step: "implement", round: 2 },
      vars,
      expectation: "any",
      session: priorSession,
    });

    expect(resumed.outcome?.ending).toEqual({ ending: "integrate" });
    expect(resumed.record.session?.id).toBe("prior-a-session");
    expect(a.calls).toHaveLength(2);
    expect(a.calls[1]!.session?.id).toBe("prior-a-session");
    expect(b.calls).toHaveLength(1);
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("primary failure latch — resumed rounds", () => {
  it(
    "keeps the session-owning harness on a resumed round in the same launch",
    resumedRoundSameLaunchKeepsSessionHarness,
  );
  it(
    "keeps the session-owning harness when a pre-resolved target enters callChain after the primary latched",
    preResolvedTargetKeepsSessionAfterConcurrentLatch,
  );
  it(
    "keeps a resumed round on its fallback session leg in a fresh launch",
    resumedRoundAcrossFreshLaunch,
  );
});
