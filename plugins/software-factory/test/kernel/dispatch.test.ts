import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { task } from "./helpers.js";
import {
  type FlowRepoOptions,
  filePerTaskHandler,
  twoPartyBarrier,
  whenTurn,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

async function runPair(opts: {
  scopeA: string[];
  scopeB: string[];
  semaphores?: { name: string; max: number }[];
  limits?: Record<string, unknown>;
  harnessSemaphores?: Record<string, string>;
  rendezvous?: boolean;
  aliases?: FlowRepoOptions["aliases"];
  tierA?: string;
  tierB?: string;
}): Promise<{ max: number; reason: string }> {
  const counter = { active: 0, max: 0 };
  let reason = "";
  await runDispatchScenario({
    repo: {
      ...(opts.semaphores ? { semaphores: opts.semaphores } : {}),
      ...(opts.limits ? { limits: opts.limits } : {}),
      ...(opts.harnessSemaphores
        ? { harnessSemaphores: opts.harnessSemaphores }
        : {}),
      ...(opts.aliases ? { aliases: opts.aliases } : {}),
    },
    tasks: [
      task("alpha", {
        scope: opts.scopeA,
        ...(opts.tierA ? { tier: opts.tierA } : {}),
      }),
      task("beta", {
        scope: opts.scopeB,
        ...(opts.tierB ? { tier: opts.tierB } : {}),
      }),
    ],
    script: (harness) => {
      const barrier = opts.rendezvous ? twoPartyBarrier() : undefined;
      // Bound by step so either task's turn takes an implement or review
      // handler no matter which calls first; the handler itself keys off the
      // worktree it runs in. Concurrent pairs rendezvous instead of sleeping
      // so the overlap assertion cannot miss under load; serialized pairs
      // keep the sleep (a barrier would deadlock them).
      for (let i = 0; i < 2; i += 1) {
        harness.script(filePerTaskHandler(counter, 20, barrier), {
          when: whenTurn({ step: "implement" }),
        });
        harness.script(filePerTaskHandler(counter, 20, barrier), {
          when: whenTurn({ step: "review" }),
        });
      }
    },
    assert: ({ dispatch, state }) => {
      expect(state.tasks.alpha!.status).toBe("merged");
      expect(state.tasks.beta!.status).toBe("merged");
      reason = dispatch.reason;
    },
  });
  return { max: counter.max, reason };
}

function registerDispatchAdmissionPart1(): void {
  it("runs disjoint areas concurrently up to the absolute limit", async () => {
    const run = await runPair({
      scopeA: ["alpha-area"],
      scopeB: ["beta-area"],
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
      rendezvous: true,
    });
    expect(run.reason).toBe("boundary");
    expect(run.max).toBe(2);
  });

  it.skipIf(process.platform === "win32")(
    "runs overlapping scopes concurrently when no dep orders them",
    async () => {
      const run = await runPair({
        scopeA: ["shared-area"],
        scopeB: ["shared-area"],
        semaphores: [{ name: "overall", max: 2 }],
        limits: { overallSemaphore: "overall" },
        rendezvous: true,
      });
      expect(run.reason).toBe("boundary");
      expect(run.max).toBe(2);
    },
  );

  it.skipIf(process.platform === "win32")(
    "runs disjoint areas concurrently even when their diffs touch the same file",
    async () => {
      const counter = { active: 0, max: 0 };
      await runDispatchScenario({
        repo: {
          semaphores: [{ name: "overall", max: 2 }],
          limits: { overallSemaphore: "overall" },
        },
        tasks: [
          task("alpha", { scope: ["alpha-area"] }),
          task("beta", { scope: ["beta-area"] }),
        ],
        script: (harness) => {
          const arrive = twoPartyBarrier();
          const handler: FakeTurnHandler = async (req, ctx) => {
            counter.active += 1;
            counter.max = Math.max(counter.max, counter.active);
            try {
              await arrive();
              const slug = path.basename(req.cwd!);
              if (fakeTurnIdentity(req).step === "review") {
                ctx.writeOutcome(
                  outcome({
                    ending: { ending: "integrate" },
                    summary: `${slug} approved`,
                    verdict: "approve",
                    changeSummary: "add shared.txt",
                  }),
                );
              } else {
                fs.writeFileSync(
                  path.join(req.cwd!, "shared.txt"),
                  "shared\n",
                  "utf8",
                );
                ctx.writeOutcome(
                  outcome({
                    ending: { ending: "integrate" },
                    summary: `${slug} implemented`,
                    changeSummary: "add shared.txt",
                  }),
                );
              }
              return fakeTurnResult(req);
            } finally {
              counter.active -= 1;
            }
          };
          // Bound by step so either task's turn takes the matching handler no
          // matter which calls first; the rendezvous (not a sleep) is what the
          // max-concurrency assertion measures.
          for (let i = 0; i < 2; i += 1) {
            harness.script(handler, { when: whenTurn({ step: "implement" }) });
            harness.script(handler, { when: whenTurn({ step: "review" }) });
          }
        },
        prime: (runtime, { harness }) => {
          harness.script(
            async (req, ctx) => {
              const state = derive(
                await runtime.store.listTasks(),
                await runtime.store.listRecords(),
                runtime.configs.process.flows,
              );
              const slugs = Object.keys(state.tasks)
                .filter((slug) => state.tasks[slug]!.status === "parked")
                .sort();
              ctx.writeOutcome(
                outcome({
                  summary: "left the park for the architect",
                  stallRoutes: slugs.map((slug) => ({
                    slug,
                    action: "leave",
                    reason: "merge queue parked it",
                  })),
                }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step: "pm" }) },
          );
        },
        assert: ({ dispatch, records }) => {
          expect(dispatch.reason).toBe("boundary");
          expect(counter.max).toBe(2);
          // Admission gates on limits, not files: both implement turns ran even
          // though both diffs touch shared.txt. The second merge parks as a
          // no-progress empty diff; that is the merge queue's verdict, not dispatch.
          expect(
            records.some((r) => r.slug === "alpha" && r.step === "implement"),
          ).toBe(true);
          expect(
            records.some((r) => r.slug === "beta" && r.step === "implement"),
          ).toBe(true);
        },
      });
    },
  );
}

function registerDispatchAdmissionPart2(): void {
  it.skipIf(process.platform === "win32")(
    "throttles one subscription even when the overall limit allows more",
    async () => {
      const run = await runPair({
        scopeA: ["alpha-area"],
        scopeB: ["beta-area"],
        semaphores: [
          { name: "overall", max: 2 },
          { name: "pool", max: 1 },
        ],
        limits: { overallSemaphore: "overall" },
        aliases: {
          architect: { harness: "fake", model: "fake-architect" },
          pm: { harness: "fake", model: "fake-pm" },
          implementer: {
            harness: "fake",
            model: "fake-impl",
            subscription: "pool",
          },
          reviewer: {
            harness: "fake",
            model: "fake-review",
            subscription: "pool",
          },
          steward: { harness: "fake", model: "fake-steward" },
          "plan-checker": { harness: "fake", model: "fake-check" },
          intent: { harness: "fake", model: "fake-intent" },
          "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
          "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
        },
      });
      expect(run.max).toBe(1);
    },
  );
}

function registerDispatchAdmissionPart3(): void {
  it.skipIf(process.platform === "win32")(
    "runs separate subscriptions in parallel within the overall limit",
    async () => {
      const run = await runPair({
        scopeA: ["alpha-area"],
        scopeB: ["beta-area"],
        semaphores: [
          { name: "overall", max: 2 },
          { name: "pool-a", max: 1 },
          { name: "pool-b", max: 1 },
        ],
        limits: { overallSemaphore: "overall" },
        aliases: {
          architect: { harness: "fake", model: "fake-architect" },
          pm: { harness: "fake", model: "fake-pm" },
          implementer: { harness: "fake", model: "fake-impl" },
          reviewer: { harness: "fake", model: "fake-review" },
          steward: { harness: "fake", model: "fake-steward" },
          "plan-checker": { harness: "fake", model: "fake-check" },
          intent: { harness: "fake", model: "fake-intent" },
          "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
          "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
          "tier-a": {
            harness: "fake",
            model: "fake-a",
            subscription: "pool-a",
          },
          "tier-b": {
            harness: "fake",
            model: "fake-b",
            subscription: "pool-b",
          },
        },
        tierA: "tier-a",
        tierB: "tier-b",
        rendezvous: true,
      });
      expect(run.reason).toBe("boundary");
      expect(run.max).toBe(2);
    },
  );
}

function registerDispatchAdmissionPart4(): void {
  it("throttles one harness semaphore even when the overall limit allows more", async () => {
    const run = await runPair({
      scopeA: ["alpha-area"],
      scopeB: ["beta-area"],
      semaphores: [
        { name: "overall", max: 2 },
        { name: "shared", max: 1 },
      ],
      limits: { overallSemaphore: "overall" },
      harnessSemaphores: { fake: "shared" },
      aliases: {
        architect: { harness: "fake", model: "fake-architect" },
        pm: { harness: "fake", model: "fake-pm" },
        implementer: { harness: "fake", model: "shared" },
        reviewer: { harness: "fake", model: "shared" },
        steward: { harness: "fake", model: "fake-steward" },
        "plan-checker": { harness: "fake", model: "fake-check" },
        intent: { harness: "fake", model: "fake-intent" },
        "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
        "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
      },
    });
    expect(run.max).toBe(1);
  });

  it("honours the absolute limit", async () => {
    const run = await runPair({
      scopeA: ["alpha-area"],
      scopeB: ["beta-area"],
      semaphores: [{ name: "overall", max: 1 }],
      limits: { overallSemaphore: "overall" },
    });
    expect(run.max).toBe(1);
  });

  it("does not charge architect, PM or infra records to the iteration turn limit", async () => {
    const model = { id: "fake" };
    await runDispatchScenario({
      repo: { limits: { turns: 1 } },
      tasks: [task("task", { scope: ["task-area"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "task\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "implemented",
              changeSummary: "add task.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "approved",
              verdict: "approve",
              changeSummary: "add task.txt",
            }),
          );
          return fakeTurnResult(req);
        });
      },
      prime: async (runtime) => {
        await runtime.store.appendRecord(
          {
            iteration: 1,
            step: "architect",
            round: 1,
            actor: "agent",
            alias: "architect",
            model,
          },
          {
            stop: { kind: "done" },
            outcome: outcome({ summary: "go", decision: "continue" }),
          },
        );
        await runtime.store.appendRecord(
          {
            iteration: 1,
            step: "pm",
            round: 1,
            actor: "agent",
            alias: "pm",
            model,
          },
          { stop: { kind: "done" }, outcome: outcome({ summary: "filed" }) },
        );
        await runtime.store.appendRecord(
          {
            iteration: 1,
            slug: "task",
            step: "implement",
            round: 1,
            actor: "agent",
            alias: "implementer",
            model,
          },
          { stop: { kind: "infra", cause: "rate" } },
        );
      },
      assert: ({ dispatch, state }) => {
        expect(dispatch.reason).toBe("drained");
        // Implement, QA and review are the task's turns; architect, PM and the
        // infra record are not charged.
        expect(dispatch.turns).toBe(3);
        expect(state.tasks.task!.status).toBe("merged");
      },
    });
  });
}

describe("dispatch admission", () => {
  registerDispatchAdmissionPart1();

  registerDispatchAdmissionPart2();

  registerDispatchAdmissionPart3();

  registerDispatchAdmissionPart4();
});
