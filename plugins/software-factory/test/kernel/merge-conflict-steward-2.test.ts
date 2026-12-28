import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { shellQuote } from "../../src/core/shell-quote.js";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { forwardedConcerns } from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import {
  INFRA_REDISPATCH_DELAYS_MS,
  runDispatch,
} from "../../src/kernel/dispatch.js";
import { STOPPED_TASK_SETTLER_STEP } from "../../src/kernel/pending-signal.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { noBound } from "../helpers/consult-bound.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { freshCounter, rmCounter } from "./continuation-helpers.js";
import { task } from "./helpers.js";
import {
  landIntegrationChange,
  scriptResolveLeavesConflict,
  stewardAliases,
} from "./merge-conflict-steward-helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  runTaskSteps,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

/** Scripts implement+review for two slugs; each writes the same conflicted file. */
function scriptConflictPair(harness: FakeHarness): void {
  for (const slug of ["alpha", "beta"]) {
    harness.script(
      (req, ctx) => {
        fs.writeFileSync(
          path.join(req.cwd!, "conflict.txt"),
          `${slug}\n`,
          "utf8",
        );
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: `${slug} side`,
            changeSummary: "write conflict.txt",
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug, step: "implement" }) },
    );
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "approved",
            verdict: "approve",
            changeSummary: "write conflict.txt",
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug, step: "review" }) },
    );
  }
}

/** A steward turn that writes `text` over the conflicted file. */
function scriptStewardResolve(slug: string, text: string): FakeTurnHandler {
  return (req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "conflict.txt"), `${text}\n`, "utf8");
    ctx.writeOutcome(outcome({ summary: `steward resolved ${slug}` }));
    return fakeTurnResult(req);
  };
}

/**
 * Two task starts whose branches predate one integration change to the same
 * file: both merges conflict, so the wave-end steward sees two candidates.
 */
async function twoParkedConflicts(
  runtime: KernelRuntime,
  repo: TmpRepo,
  checkout: string,
): Promise<void> {
  const alpha = task("alpha", { scope: ["conflict.txt"] });
  const beta = task("beta", { scope: ["conflict.txt"] });
  await writeTask(runtime, alpha);
  await writeTask(runtime, beta);
  await ensureTaskWorktree(runtime, alpha);
  await ensureTaskWorktree(runtime, beta);
  await runTaskSteps(runtime, alpha);
  await runTaskSteps(runtime, beta);
  landIntegrationChange(repo, checkout);
}

async function retriesTransientlyDeadStewardLegPart1(
  repo: TmpRepo,
  goal: string,
  checkout: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  scriptConflictPair(harness);
  scriptResolveLeavesConflict(harness);
  let alphaStewardCalls = 0;
  harness.script(
    (req, ctx) => {
      alphaStewardCalls += 1;
      if (alphaStewardCalls === 1)
        return fakeTurnResult(req, {
          stop: { kind: "infra", cause: "network", details: "ECONNRESET" },
        });
      return scriptStewardResolve("alpha", "alpha-resolved")(req, ctx);
    },
    {
      when: whenTurn({ slug: "alpha", step: "steward" }),
      fallback: true,
    },
  );
  harness.script(scriptStewardResolve("beta", "beta-resolved"), {
    when: whenTurn({ slug: "beta", step: "steward" }),
  });

  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await twoParkedConflicts(runtime, repo, checkout);
  const sleeps: number[] = [];
  const result = await runDispatch(runtime, {
    ...noBound,
    iteration: 1,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  // The first leg died, beta still landed in that wave, and the re-dispatch
  // spent the same bounded backoff a task turn would before resolving.
  expect(result.reason).toBe("boundary");
  expect(sleeps).toEqual([INFRA_REDISPATCH_DELAYS_MS[0]!]);
  expect(alphaStewardCalls).toBe(2);

  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.alpha!.status).toBe("merged");
  expect(state.tasks.beta!.status).toBe("merged");

  return { records };
}

async function retriesTransientlyDeadStewardLegPart2(
  repo: TmpRepo,
  scope: Awaited<ReturnType<typeof retriesTransientlyDeadStewardLegPart1>>,
) {
  const { records } = scope;
  expect(repo.git(["show", "factory/demo:conflict.txt"]).stdout.trim()).toBe(
    "alpha-resolved",
  );
  const alphaTurns = records.filter(
    (r) => r.slug === "alpha" && r.step === "steward" && r.actor === "agent",
  );
  expect(alphaTurns.map((r) => r.stop)).toEqual([
    { kind: "infra", cause: "network", details: "ECONNRESET" },
    { kind: "done" },
  ]);
}

async function keepsWaveGoingWhenOneConflictPart1(
  repo: TmpRepo,
  goal: string,
  checkout: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  scriptConflictPair(harness);
  scriptResolveLeavesConflict(harness);
  for (let attempt = 0; attempt < 3; attempt++) {
    harness.script(
      (req) =>
        fakeTurnResult(req, {
          stop: { kind: "infra", cause: "auth", details: "no route" },
        }),
      { when: whenTurn({ slug: "alpha", step: "steward" }) },
    );
  }
  harness.script(scriptStewardResolve("beta", "steward-resolved"), {
    when: whenTurn({ slug: "beta", step: "steward" }),
  });
  scriptStallLeave(harness, ["alpha"]);

  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await twoParkedConflicts(runtime, repo, checkout);
  const result = await runDispatch(runtime, { ...noBound, iteration: 1 });

  // Alpha's leg died first, but beta's conflict was still resolved and
  // landed; only then does the launch stop, naming the dead candidate.
  expect(result.reason).toBe("infra");
  expect(result.cause).toEqual({
    kind: "boundary",
    detail: "alpha: auth: no route",
  });

  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.alpha!.status).toBe("parked");
  expect(state.tasks.alpha!.cause?.kind === "conflict").toBe(true);
  expect(state.tasks.beta!.status).toBe("merged");
  expect(repo.git(["show", "factory/demo:conflict.txt"]).stdout.trim()).toBe(
    "steward-resolved",
  );

  const deadTurn = records.find(
    (r) => r.slug === "alpha" && r.step === "steward" && r.actor === "agent",
  )!;

  return { records, deadTurn };
}

async function keepsWaveGoingWhenOneConflictPart2(
  scope: Awaited<ReturnType<typeof keepsWaveGoingWhenOneConflictPart1>>,
) {
  const { deadTurn, records } = scope;
  expect(deadTurn.stop).toEqual({
    kind: "infra",
    cause: "auth",
    details: "no route",
  });
  const betaTurn = records.find(
    (r) => r.slug === "beta" && r.step === "steward" && r.actor === "agent",
  )!;
  expect(betaTurn.seq).toBeGreaterThan(deadTurn.seq);
  // A dead leg is a deferral, not an unresolvable hold: no pointer.
  expect(
    forwardedConcerns(records).filter((c) =>
      c.text.startsWith("steward: alpha unmerged"),
    ),
  ).toHaveLength(0);
}

async function twoParkedStewardCalls(
  repo: TmpRepo,
  goal: string,
  checkout: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  scriptConflictPair(harness);
  scriptResolveLeavesConflict(harness);
  const requests: { slug: string; cwd: string; sessionId?: string }[] = [];
  for (const slug of ["alpha", "beta"]) {
    harness.script(
      (req, ctx) => {
        requests.push({ slug, cwd: req.cwd, sessionId: req.session?.id });
        return scriptStewardResolve(slug, `${slug}-resolved`)(req, ctx);
      },
      { when: whenTurn({ slug, step: "steward" }) },
    );
  }
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await twoParkedConflicts(runtime, repo, checkout);
  const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
  expect(result.reason).toBe("boundary");
  const records = await runtime.store.listRecords();
  const stewardTurn = (slug: string) =>
    records.find(
      (r) => r.slug === slug && r.step === "steward" && r.actor === "agent",
    )!;
  return {
    requests,
    alphaSession: stewardTurn("alpha").session,
    betaSession: stewardTurn("beta").session,
  };
}

async function secondConflictScope(
  repo: TmpRepo,
  checkout: string,
  goal: string,
  marker: string,
) {
  const repoYaml = yaml.parse(repo.readFile(".factory/repo.yaml"));
  const move = [
    `if [ ! -f ${shellQuote(marker)} ] && grep -q resolved conflict.txt; then`,
    `touch ${shellQuote(marker)};`,
    `printf "moved\\n" > ${shellQuote(`${checkout}/conflict.txt`)} &&`,
    `git -C ${shellQuote(checkout)} add conflict.txt &&`,
    `git -C ${shellQuote(checkout)} commit -m moved &&`,
    `git -C ${shellQuote(checkout)} checkout -- conflict.txt;`,
    `fi`,
  ].join(" ");
  repoYaml.gates = [
    { id: "move", command: `sh -c ${shellQuote(move)}` },
    { id: "readme", command: "test -f README.md" },
  ];
  repo.writeFile(".factory/repo.yaml", yaml.stringify(repoYaml));
  repo.commit("factory gates");

  const harness = new FakeHarness({ id: "fake" });
  let implementTurns = 0;
  harness.script(
    (req, ctx) => {
      implementTurns += 1;
      fs.writeFileSync(
        path.join(req.cwd!, "conflict.txt"),
        `${implementTurns === 1 ? "task" : "resolved\nmoved"}\n`,
        "utf8",
      );
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: `implement turn ${implementTurns}`,
          changeSummary: "update conflict.txt",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "implement" }), fallback: true },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "approved",
          verdict: "approve",
          changeSummary: "update conflict.txt",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "review" }), fallback: true },
  );
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(
        path.join(req.cwd!, "conflict.txt"),
        "resolved\n",
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "resolved the first head" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "resolve" }) },
  );
  scriptStallLeave(harness, ["task"]);

  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const file = task("task", { scope: ["conflict.txt"] });
  await writeTask(runtime, file);
  await ensureTaskWorktree(runtime, file);
  await runTaskSteps(runtime, file);
  landIntegrationChange(repo, checkout);
  expect(
    (await runDispatch(runtime, { ...noBound, iteration: 1 })).reason,
  ).toBe("boundary");

  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.task!.status).toBe("merged");
  // The second conflict surfaced at the next verdict turn's pre-turn sync and
  // went to one dev turn; the resolve step ran only for the first merge.
  expect(
    records.filter(
      (r) => r.slug === "task" && r.step === STOPPED_TASK_SETTLER_STEP,
    ),
  ).toHaveLength(0);
  expect(
    records.filter(
      (r) => r.slug === "task" && r.step === "resolve" && r.actor === "agent",
    ),
  ).toHaveLength(1);
  expect(
    records.filter(
      (r) =>
        r.slug === "task" &&
        r.step === "sync" &&
        r.cause?.kind === "base-conflict",
    ),
  ).toHaveLength(1);
  expect(
    records.filter(
      (r) =>
        r.slug === "task" &&
        r.step === "implement" &&
        r.actor === "agent" &&
        r.endedAt !== undefined,
    ),
  ).toHaveLength(2);
  expect(
    records.filter(
      (r) => r.slug === "task" && r.step === "merge" && r.ok === false,
    ).length,
  ).toBeGreaterThanOrEqual(1);
  expect(repo.git(["show", "factory/demo:conflict.txt"]).stdout.trim()).toBe(
    "resolved\nmoved",
  );
}

function registerStewardPart3(): void {
  it("routes a second conflict to one dev turn instead of resolving twice", async () => {
    const marker = freshCounter();
    const { repo, goal } = setupFlowRepo({ aliases: stewardAliases });
    const checkout = goalCheckout(repo, goal);
    try {
      await secondConflictScope(repo, checkout, goal, marker);
    } finally {
      rmCounter(marker);
      cleanupFlowRepo(repo);
    }
  });
  it("keeps the wave going when one conflict candidate's steward leg dies", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: stewardAliases,
      onInfra: "stop",
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    const checkout = goalCheckout(repo, goal);
    try {
      const scope1 = await keepsWaveGoingWhenOneConflictPart1(
        repo,
        goal,
        checkout,
      );
      await keepsWaveGoingWhenOneConflictPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerStewardPart4(): void {
  it("retries a transiently dead steward leg after its backoff", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: stewardAliases,
      onInfra: "stop",
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    const checkout = goalCheckout(repo, goal);
    try {
      const scope1 = await retriesTransientlyDeadStewardLegPart1(
        repo,
        goal,
        checkout,
      );
      await retriesTransientlyDeadStewardLegPart2(repo, scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerStewardPart5(): void {
  it("runs both parked steward candidates sessionless in their own worktrees", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: stewardAliases,
      onInfra: "stop",
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    const checkout = goalCheckout(repo, goal);
    try {
      const { requests, alphaSession, betaSession } =
        await twoParkedStewardCalls(repo, goal, checkout);
      expect(requests.map((r) => r.slug)).toEqual(["alpha", "beta"]);
      expect(requests[0]!.sessionId).toBeUndefined();
      expect(requests[1]!.sessionId).toBeUndefined();
      expect(requests[1]!.cwd).not.toBe(requests[0]!.cwd);
      expect(alphaSession?.cwd).toBe(requests[0]!.cwd);
      expect(betaSession?.cwd).toBe(requests[1]!.cwd);
      expect(betaSession?.id).not.toBe(alphaSession?.id);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

describe("steward", () => {
  registerStewardPart3();

  registerStewardPart4();

  registerStewardPart5();
});
