import { describe, expect, it } from "bun:test";
import path from "node:path";
import {
  acquireLease,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { semaphoreDeclarationsSchema } from "../../src/kernel/config/semaphore-schema.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { gateLeaseRequest } from "../../src/kernel/gate-lease-request.js";
import { runGates } from "../../src/kernel/gates.js";
import { nonModelFindings } from "../../src/kernel/preflight.js";
import {
  mergeSemaphoreDeclarations,
  semaphoresFor,
} from "../../src/kernel/semaphores.js";
import { noBound } from "../helpers/consult-bound.js";
import { withLeaseDb } from "../helpers/lease-process.js";
import { waitForCondition } from "../helpers/process.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { oneStepFlow } from "./semaphores-helpers.js";
import { outcome } from "./test-env.js";

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("semaphore backpressure schema and preflight", () => {
  it("validates backpressure declarations in config schema", () => {
    expect(
      semaphoreDeclarationsSchema.safeParse([
        {
          name: "tests-gate",
          max: 2,
          backpressure: [{ target: "overall", triggerAt: 2, releaseAt: 0 }],
        },
      ]).success,
    ).toBe(true);
    expect(
      semaphoreDeclarationsSchema.safeParse([
        {
          name: "tests-gate",
          max: 2,
          backpressure: [
            { target: "overall", triggerAt: 2, releaseAt: 1, limit: 1 },
          ],
        },
      ]).success,
    ).toBe(true);
    expect(
      semaphoreDeclarationsSchema.safeParse([
        {
          name: "tests-gate",
          max: 2,
          backpressure: [{ target: "overall", triggerAt: 2, releaseAt: 2 }],
        },
      ]).success,
    ).toBe(false);
    expect(
      semaphoreDeclarationsSchema.safeParse([
        {
          name: "tests-gate",
          max: 2,
          backpressure: [{ target: "overall", triggerAt: 0, releaseAt: 0 }],
        },
      ]).success,
    ).toBe(false);
    expect(
      semaphoreDeclarationsSchema.safeParse([
        {
          name: "tests-gate",
          max: 2,
          backpressure: [
            { target: "overall", triggerAt: 2, releaseAt: 0, limit: 0 },
          ],
        },
      ]).success,
    ).toBe(false);
    expect(
      semaphoreDeclarationsSchema.safeParse([
        {
          name: "tests-gate",
          max: 2,
          backpressure: [{ target: "tests-gate", triggerAt: 1, releaseAt: 0 }],
        },
      ]).success,
    ).toBe(false);
    expect(
      semaphoreDeclarationsSchema.safeParse([
        {
          name: "tests-gate",
          max: 2,
          backpressure: [
            { target: "overall", triggerAt: 2, releaseAt: 0 },
            { target: "overall", triggerAt: 3, releaseAt: 1 },
          ],
        },
      ]).success,
    ).toBe(false);
  });

  it("allows gate-to-turn backpressure and merges non-conflicting layer rules", async () => {
    const { repo, goal } = setupFlowRepo({
      repoSemaphores: [{ name: "tests-gate", max: 1 }],
      semaphores: [
        { name: "overall", max: 3 },
        {
          name: "tests-gate",
          max: 1,
          backpressure: [{ target: "overall", triggerAt: 1, releaseAt: 0 }],
        },
      ],
      limits: { overallSemaphore: "overall" },
      gates: [{ id: "tests", command: "true", semaphores: ["tests-gate"] }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const merged = mergeSemaphoreDeclarations(runtime.configs);
      expect(merged.conflicts).toEqual([]);
      expect(
        merged.declarations.find((d) => d.name === "tests-gate")?.backpressure,
      ).toEqual([{ target: "overall", triggerAt: 1, releaseAt: 0 }]);

      const findings = (
        await nonModelFindings({
          configs: runtime.configs,
          files: runtime.configs.files!,
        })
      ).findings;
      expect(findings.filter((f) => f.key.startsWith("semaphores."))).toEqual(
        [],
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("refuses undeclared targets, conflicting rules, cycles and turn-to-gate inversion", async () => {
    const { repo, goal } = setupFlowRepo({
      repoSemaphores: [
        {
          name: "tests-gate",
          max: 1,
          backpressure: [{ target: "missing", triggerAt: 1, releaseAt: 0 }],
        },
        {
          name: "shared-bp",
          max: 2,
          backpressure: [{ target: "overall", triggerAt: 2, releaseAt: 0 }],
        },
      ],
      semaphores: [
        {
          name: "overall",
          max: 3,
          backpressure: [{ target: "mid", triggerAt: 1, releaseAt: 0 }],
        },
        {
          name: "mid",
          max: 2,
          backpressure: [{ target: "tests-gate", triggerAt: 1, releaseAt: 0 }],
        },
        {
          name: "shared-bp",
          max: 2,
          backpressure: [{ target: "overall", triggerAt: 3, releaseAt: 1 }],
        },
      ],
      limits: { overallSemaphore: "overall" },
      gates: [{ id: "tests", command: "true", semaphores: ["tests-gate"] }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const findings = (
        await nonModelFindings({
          configs: runtime.configs,
          files: runtime.configs.files!,
        })
      ).findings;
      expect(
        findings.some(
          (f) =>
            f.key === "semaphores.tests-gate.backpressure" &&
            f.message.includes('no semaphore named "missing"'),
        ),
      ).toBe(true);
      expect(
        findings.some(
          (f) =>
            f.key === "semaphores.shared-bp.backpressure" &&
            f.message.includes("conflicts"),
        ),
      ).toBe(true);
      expect(
        findings.some(
          (f) =>
            f.key === "semaphores.overall.backpressure" &&
            f.message.includes("gate wait for turn capacity"),
        ),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("refuses script-turn backpressure on gate capacity for default and configured script semaphores", async () => {
    const cases: Array<{
      limits: { scriptSemaphore?: string };
      script: string;
    }> = [
      { limits: {}, script: "script" },
      {
        limits: { scriptSemaphore: "script-custom" },
        script: "script-custom",
      },
    ];
    for (const { limits, script } of cases) {
      const { repo, goal } = setupFlowRepo({
        repoSemaphores: [{ name: "tests-gate", max: 1 }],
        semaphores: [
          {
            name: script,
            max: 3,
            backpressure: [
              { target: "tests-gate", triggerAt: 1, releaseAt: 0 },
            ],
          },
        ],
        limits,
        gates: [{ id: "tests", command: "true", semaphores: ["tests-gate"] }],
      });
      try {
        const runtime = await makeRuntime(repo, goal, {
          fake: new FakeHarness({ id: "fake" }),
        });
        const findings = (
          await nonModelFindings({
            configs: runtime.configs,
            files: runtime.configs.files!,
          })
        ).findings;
        expect(
          findings.some(
            (f) =>
              f.key === `semaphores.${script}.backpressure` &&
              f.message.includes("gate wait for turn capacity"),
          ),
        ).toBe(true);
      } finally {
        cleanupFlowRepo(repo);
      }
    }
  });

  it("refuses backpressure cycles spanning config layers", async () => {
    const { repo, goal } = setupFlowRepo({
      repoSemaphores: [
        {
          name: "gate-a",
          max: 1,
          backpressure: [{ target: "gate-b", triggerAt: 1, releaseAt: 0 }],
        },
      ],
      semaphores: [
        {
          name: "gate-b",
          max: 1,
          backpressure: [{ target: "gate-a", triggerAt: 1, releaseAt: 0 }],
        },
      ],
      gates: [
        { id: "a", command: "true", semaphores: ["gate-a"] },
        { id: "b", command: "true", semaphores: ["gate-b"] },
      ],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const findings = (
        await nonModelFindings({
          configs: runtime.configs,
          files: runtime.configs.files!,
        })
      ).findings;
      expect(
        findings.some(
          (f) =>
            f.key === "semaphores.gate-a.backpressure" &&
            f.message.includes("cycle"),
        ),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("queued gates apply backpressure in dispatch", () => {
  it("slows new task starts while gates queue, lets running work finish, keeps one start possible, and wakes dispatch on release", async () => {
    const { repo, goal } = setupFlowRepo({
      repoSemaphores: [
        {
          name: "tests-gate",
          max: 1,
          backpressure: [
            { target: "overall", triggerAt: 1, releaseAt: 0, limit: 1 },
          ],
        },
      ],
      semaphores: [{ name: "overall", max: 3 }],
      limits: { overallSemaphore: "overall" },
      process: oneStepFlow([]),
      gates: [{ id: "tests", command: "true", semaphores: ["tests-gate"] }],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const semaphores = semaphoresFor(runtime.configs);
      const gates: Record<string, ReturnType<typeof deferred>> = {
        "task-a": deferred(),
        "task-b": deferred(),
        "task-c": deferred(),
      };
      const started: string[] = [];

      harness.script(
        async (req, ctx) => {
          const id = fakeTurnIdentity(req);
          const slug = id.slug;
          if (!slug) {
            throw new Error(
              `expected task slug on turn identity, got ${JSON.stringify(id)}`,
            );
          }
          started.push(slug);
          await gates[slug]!.promise;
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: `${slug} done`,
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }), fallback: true },
      );

      await writeTask(runtime, task("task-a", { type: "fact-finder" }));
      await writeTask(runtime, task("task-b", { type: "fact-finder" }));
      await writeTask(runtime, task("task-c", { type: "fact-finder" }));

      const dbPath = path.join(repo.dir, "..", "leases.sqlite");
      await withLeaseDb(dbPath, async () => {
        const waiting = () =>
          readLeaseStoreStatus({ dbPath }).waiting.map((lease) =>
            lease.semaphores.map((sem) => sem.name).join("+"),
          );
        // Hold the gate's lease externally and queue one gate wait, so pressure
        // is active before dispatch.
        const gateHolder = await acquireLease(
          {
            ...gateLeaseRequest(runtime.configs, repo.dir, "tests")!,
            priority: 0,
            waitLimitMs: 60_000,
          },
          { dbPath },
        );
        const gateRun = runGates(runtime, repo.dir);
        await waitForCondition(
          () => waiting().includes("tests-gate"),
          "gate wait queued",
        );

        const dispatchPromise = runDispatch(runtime, {
          ...noBound,
          iteration: 1,
        });

        // One task starts even while pressured; the other two queue behind the
        // gate's cap on the machine-scoped turn semaphore.
        await waitForCondition(
          () =>
            started.length === 1 &&
            waiting().filter((names) => names.includes("overall")).length === 2,
          "one task started under backpressure",
        );
        expect(started).toHaveLength(1);

        // Releasing the gate drains the queue and wakes dispatch while the first
        // task is still running.
        await gateHolder.release();
        const gateResults = await gateRun;
        expect(gateResults.map((c) => c.ok)).toEqual([true]);

        await waitForCondition(
          () => started.length === 3,
          "all three tasks started after backpressure release",
        );
        gates["task-a"]!.resolve();
        gates["task-b"]!.resolve();
        gates["task-c"]!.resolve();
        await dispatchPromise;
      });

      expect(semaphores.held("overall")).toBe(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
