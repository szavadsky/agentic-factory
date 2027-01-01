import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  acquireLease,
  readLeaseStoreStatus,
  repoLeaseScope,
} from "../../src/core/lease-store.js";
import {
  type FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { gateDefinition } from "../../src/kernel/gate-definition.js";
import { judgedGates } from "../../src/kernel/gate-tree.js";
import { runGates } from "../../src/kernel/gates.js";
import type { KernelRuntime, StepRecord } from "../../src/kernel/types.js";
import { withLeaseDb } from "../helpers/lease-process.js";
import { waitForCondition } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";
import { cleanup, makeGoal, recordsOf } from "./e2e-helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { outcome as goalOutcome } from "./test-env.js";
import {
  gatesYaml,
  harnessHolding,
  harnessHoldingTester,
  launchWith,
  runYaml,
  until,
} from "./tester-helpers.js";

/** The one tests-gate permit of the repo at `root`, held from outside the run. */
function holdGateSlot(dbPath: string, root: string) {
  return acquireLease(
    {
      semaphores: [
        {
          name: "tests-gate",
          max: 1,
          declaredIn: "repo.yaml",
          scope: repoLeaseScope(root),
        },
      ],
      priority: 0,
      waitLimitMs: 60_000,
    },
    { dbPath },
  );
}

const testerCalls = (harness: FakeHarness) =>
  harness.calls.filter((call) => fakeTurnIdentity(call).step === "tester");

describe("tester beside the iteration loop", () => {
  it("dispatches iteration 1 while the tester turn is in flight and records it skipped when it outlives the launch", async () => {
    const goal = makeGoal({
      runYaml: runYaml("steer", "run the e2e suite"),
      repoYaml: gatesYaml("{ id: fast, command: 'true' }"),
    });
    try {
      let testerStarted = () => {};
      const started = new Promise<void>((resolve) => {
        testerStarted = resolve;
      });
      const harness = harnessHolding(() => started);
      harness.script(
        async (req, ctx) => {
          testerStarted();
          await new Promise<void>((resolve) =>
            req.signal?.addEventListener("abort", () => resolve(), {
              once: true,
            }),
          );
          ctx.writeOutcome(goalOutcome());
          return fakeTurnResult(req);
        },
        { when: (req) => fakeTurnIdentity(req).step === "tester" },
      );
      await launchWith(goal, harness);

      // The architect turn could only answer after the tester turn began, so
      // the loop was dispatching while the tester was in flight.
      expect(testerCalls(harness)).toHaveLength(1);
      const records = await recordsOf(goal);
      const wrapper = records.filter(
        (r) => r.step === "tester" && r.actor === "script",
      );
      expect(wrapper).toHaveLength(1);
      expect(wrapper[0]?.skipped).toBe(true);
      expect(wrapper[0]?.endedAt).toBeDefined();
      const turn = records.find(
        (r) => r.step === "tester" && r.actor === "agent",
      );
      expect(turn?.stop).toEqual({ kind: "cancelled" });
    } finally {
      cleanup(goal);
    }
  });

  it.skipIf(process.platform === "win32")(
    "leaves no gate process behind when the tester outlives the launch",
    async () => {
      const pidFile = path.join(makeTmp("factory-tester-pid-"), "gate.pid");
      const goal = makeGoal({
        runYaml: runYaml("separate"),
        repoYaml: gatesYaml(
          `{ id: e2e, tier: slow, describe: e2e, command: "echo $$ > ${pidFile}; exec sleep 60" }`,
        ),
      });
      try {
        const harness = harnessHolding(() =>
          until(
            () =>
              fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8") !== "",
          ),
        );
        await launchWith(goal, harness);

        const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
        expect(() => process.kill(pid, 0)).toThrow();
        const wrapper = (await recordsOf(goal)).find(
          (r) => r.step === "tester" && r.actor === "script",
        );
        expect(wrapper?.skipped).toBe(true);
        expect(testerCalls(harness)).toHaveLength(0);
      } finally {
        removeTreeSync(path.dirname(pidFile));
        cleanup(goal);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "starts no tester and runs no slow gate under mode off",
    async () => {
      const marker = path.join(makeTmp("factory-tester-off-"), "slow.ran");
      const goal = makeGoal({
        runYaml: runYaml("off", "run the e2e suite"),
        repoYaml: gatesYaml(
          `{ id: e2e, tier: slow, describe: e2e, command: "touch ${marker}" }`,
        ),
      });
      try {
        const harness = harnessHolding(async () => {});
        await launchWith(goal, harness);
        expect(harness.calls.length).toBeGreaterThan(0);
        expect(testerCalls(harness)).toHaveLength(0);
        expect(fs.existsSync(marker)).toBe(false);
        expect(
          (await recordsOf(goal)).filter((r) => r.step === "tester"),
        ).toHaveLength(0);
      } finally {
        removeTreeSync(path.dirname(marker));
        cleanup(goal);
      }
    },
  );

  it("starts no tester when the mode is on but no slow work is configured", async () => {
    const goal = makeGoal({
      runYaml: runYaml("steer"),
      repoYaml: gatesYaml(`{ id: fast, command: 'true' }`),
    });
    try {
      const harness = harnessHolding(async () => {});
      await launchWith(goal, harness);
      expect(harness.calls.length).toBeGreaterThan(0);
      expect(testerCalls(harness)).toHaveLength(0);
      expect(
        (await recordsOf(goal)).filter((r) => r.step === "tester"),
      ).toHaveLength(0);
    } finally {
      cleanup(goal);
    }
  });

  it.skipIf(process.platform === "win32")(
    "runs a prompt-only slow tier as one tester turn with no gate run",
    async () => {
      const marker = path.join(makeTmp("factory-tester-fast-"), "fast.ran");
      const goal = makeGoal({
        runYaml: runYaml("steer", "run the e2e suite"),
        repoYaml: gatesYaml(`{ id: fast, command: "touch ${marker}" }`),
      });
      try {
        const harness = harnessHoldingTester(() =>
          until(async () =>
            (await recordsOf(goal)).some(
              (r) => r.step === "tester" && r.actor === "script" && r.endedAt,
            ),
          ),
        );
        await launchWith(goal, harness);
        const [call] = testerCalls(harness);
        expect(testerCalls(harness)).toHaveLength(1);
        expect(call ? promptWithFolder(call) : undefined).toContain(
          "no slow gate ran",
        );
        expect(call ? promptWithFolder(call) : undefined).toContain(
          "run the e2e suite",
        );
        expect(call?.cwd).not.toBe(goal.repo.dir);
        const wrapper = (await recordsOf(goal)).find(
          (r) => r.step === "tester" && r.actor === "script",
        );
        expect(wrapper).toMatchObject({ ok: true, checks: [] });
        expect(wrapper?.skipped).toBeUndefined();
        expect(fs.existsSync(marker)).toBe(false);
      } finally {
        removeTreeSync(path.dirname(marker));
        cleanup(goal);
      }
    },
  );

  it("runs the slow gates before the slow prompt and hands the turn their results", async () => {
    const goal = makeGoal({
      runYaml: runYaml("separate", "run the e2e suite"),
      repoYaml: gatesYaml(
        "{ id: e2e, tier: slow, describe: e2e, command: 'echo slow-ran; exit 1' }",
      ),
    });
    try {
      // The agent record exists before the turn's lease wait, so only the
      // harness call proves the turn ran before the launch can end.
      let harness!: FakeHarness;
      harness = harnessHoldingTester(() =>
        until(async () => testerCalls(harness).length > 0),
      );
      await launchWith(goal, harness);
      const [call] = testerCalls(harness);
      expect(call ? promptWithFolder(call) : undefined).toContain("- e2e: red");
      const wrapper = (await recordsOf(goal)).find(
        (r) => r.step === "tester" && r.actor === "script",
      );
      expect(wrapper?.ok).toBe(false);
      expect(wrapper?.checks?.map((check) => check.name)).toEqual(["e2e"]);
      expect(wrapper?.commit).toMatch(/^[0-9a-f]{40}$/);
    } finally {
      cleanup(goal);
    }
  });

  it.skipIf(process.platform === "win32")(
    "reuses the slow gate verdict on an unchanged goal head across launches",
    async () => {
      const marker = path.join(makeTmp("factory-tester-reuse-"), "slow.runs");
      const goal = makeGoal({
        runYaml: runYaml("separate"),
        repoYaml: gatesYaml(
          `{ id: e2e, tier: slow, describe: e2e, command: "echo ran >> ${marker}" }`,
        ),
      });
      try {
        const testerDone = async () =>
          (await recordsOf(goal)).filter(
            (r) => r.step === "tester" && r.actor === "script" && r.endedAt,
          );
        for (const launch of [1, 2]) {
          await launchWith(
            goal,
            harnessHoldingTester(async () => {
              await until(async () => (await testerDone()).length === launch);
            }),
          );
        }
        expect(fs.readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(
          1,
        );
        const [first, second] = await testerDone();
        expect(first?.tree).toBeDefined();
        expect(second?.tree).toBe(first?.tree);
        expect(second?.reusedFrom).toBe(first?.seq);
        expect(second?.checks?.map((c) => c.name)).toEqual(["e2e"]);
      } finally {
        removeTreeSync(path.dirname(marker));
        cleanup(goal);
      }
    },
  );
});

describe("slow gate queued on a semaphore when the launch drains", () => {
  it("is dropped and never spawned", async () => {
    const root = makeTmp("factory-tester-queued-");
    try {
      const marker = path.join(root, "queued.ran");
      const runtime = {
        paths: { repoRoot: root },
        store: { goalDir: root },
        configs: {
          repo: {
            semaphores: [{ name: "tests-gate", max: 1 }],
            gates: [
              {
                id: "e2e",
                tier: "slow",
                describe: "e2e",
                command: `touch ${marker}`,
                semaphores: ["tests-gate"],
              },
            ],
          },
        },
      } as unknown as KernelRuntime;
      const dbPath = path.join(root, "leases.sqlite");
      await withLeaseDb(dbPath, async () => {
        const holder = await holdGateSlot(dbPath, root);
        const abort = new AbortController();
        const running = runGates(runtime, root, {
          only: new Set(["e2e"]),
          signal: abort.signal,
        });
        await waitForCondition(
          () => readLeaseStoreStatus({ dbPath }).waiting.length === 1,
          "slow gate queued",
        );
        abort.abort();
        expect(await running).toEqual([]);
        await holder.release();
        expect(fs.existsSync(marker)).toBe(false);
        expect(readLeaseStoreStatus({ dbPath }).holds).toEqual([]);
      });
    } finally {
      removeTreeSync(root);
    }
  });

  it("spawns nothing when the grant lands in the abort's tick", async () => {
    const root = makeTmp("factory-tester-grant-abort-");
    try {
      const marker = path.join(root, "granted.ran");
      const runtime = {
        paths: { repoRoot: root },
        store: { goalDir: root },
        configs: {
          repo: {
            semaphores: [{ name: "tests-gate", max: 1 }],
            gates: [
              {
                id: "e2e",
                tier: "slow",
                describe: "e2e",
                command: `touch ${marker}`,
                semaphores: ["tests-gate"],
              },
            ],
          },
        },
      } as unknown as KernelRuntime;
      const dbPath = path.join(root, "leases.sqlite");
      await withLeaseDb(dbPath, async () => {
        const holder = await holdGateSlot(dbPath, root);
        const abort = new AbortController();
        const running = runGates(runtime, root, {
          only: new Set(["e2e"]),
          signal: abort.signal,
        });
        await waitForCondition(
          () => readLeaseStoreStatus({ dbPath }).waiting.length === 1,
          "slow gate queued",
        );
        holder.releaseSync();
        abort.abort();
        expect(await running).toEqual([]);
        expect(fs.existsSync(marker)).toBe(false);
        expect(readLeaseStoreStatus({ dbPath }).holds).toEqual([]);
      });
    } finally {
      removeTreeSync(root);
    }
  });
});

describe("tester verdict reuse", () => {
  const gate = { id: "e2e", command: "true", tier: "slow" as const };
  const slowGate = (id: string) => ({
    id,
    command: "true",
    tier: "slow" as const,
  });
  const check = (ok: boolean) => ({
    name: "e2e",
    ok,
    summary: ok ? "pass" : "exit 1",
    output: "",
    fingerprint: "",
    details: { gateDefinition: gateDefinition(gate) },
  });
  const tester = (patch: Partial<StepRecord>): StepRecord =>
    ({
      seq: 1,
      step: "tester",
      actor: "script",
      tree: "T",
      endedAt: new Date(1).toISOString(),
      ok: true,
      checks: [check(true)],
      ...patch,
    }) as unknown as StepRecord;

  it("reuses a green record on the same tree and gate set", () => {
    const record = tester({});
    expect(
      judgedGates([gate], [record], "T", { reuse: "green" }).map(
        (entry) => entry.reusedFrom,
      ),
    ).toEqual([record]);
  });

  it("does not reuse a record judged on another tree", () => {
    expect(
      judgedGates([gate], [tester({ tree: "other" })], "T", { reuse: "green" }),
    ).toEqual([]);
  });

  it("does not reuse a red or skipped record", () => {
    expect(
      judgedGates(
        [gate],
        [tester({ ok: false, checks: [check(false)] })],
        "T",
        {
          reuse: "green",
        },
      ),
    ).toEqual([]);
    expect(
      judgedGates([gate], [tester({ skipped: true })], "T", { reuse: "green" }),
    ).toEqual([]);
  });

  it("does not reuse a verdict that predates a newly added slow gate", () => {
    expect(
      judgedGates([slowGate("e2e"), slowGate("perf")], [tester({})], "T", {
        reuse: "green",
      }).map((entry) => entry.gate),
    ).toEqual(["e2e"]);
  });

  it("does not reuse a verdict whose slow gate was renamed", () => {
    expect(
      judgedGates([slowGate("perf")], [tester({})], "T", { reuse: "green" }),
    ).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "re-runs a red slow gate on the next launch instead of reusing it",
    async () => {
      const marker = path.join(makeTmp("factory-tester-red-"), "slow.runs");
      const goal = makeGoal({
        runYaml: runYaml("steer"),
        repoYaml: gatesYaml(
          `{ id: e2e, tier: slow, describe: e2e, command: "echo ran >> ${marker}; exit 1" }`,
        ),
      });
      try {
        const finished = async () =>
          (await recordsOf(goal)).filter(
            (r) => r.step === "tester" && r.actor === "script" && r.endedAt,
          );
        for (const launch of [1, 2]) {
          await launchWith(
            goal,
            harnessHoldingTester(async () => {
              await until(async () => (await finished()).length === launch);
            }),
          );
        }
        expect(fs.readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(
          2,
        );
        const [, second] = await finished();
        expect(second?.reusedFrom).toBeUndefined();
      } finally {
        removeTreeSync(path.dirname(marker));
        cleanup(goal);
      }
    },
  );
});
