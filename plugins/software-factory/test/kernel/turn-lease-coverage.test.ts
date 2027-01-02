import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  acquireLease,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { derive } from "../../src/kernel/derive.js";
import { admitAction } from "../../src/kernel/dispatch-admit.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { StepSlots } from "../../src/kernel/flow-step.js";
import { leaseHoldNames } from "../helpers/lease-holds.js";
import { waitFor, withLeaseDb } from "../helpers/lease-process.js";
import { setPipeline } from "./dev-cicd-coalescing-helpers.js";
import { seedConcernRaise } from "./dev-cicd-dispatch-helpers.js";
import { slotTestState } from "./dispatch-state-helpers.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { implementerVars } from "./tier-fallback-helpers.js";

const STORE_MODULE = path.resolve(
  import.meta.dir,
  "../../src/core/lease-store.ts",
);

const tempDirs: string[] = [];
const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    removeTreeSync(tempDirs.pop()!);
  }
  while (reposToClean.length > 0) cleanupFlowRepo(reposToClean.pop()!);
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function observeHoldNames(dbPath: string): Promise<string[]> {
  const source = `
import { readLeaseStoreStatus } from ${JSON.stringify(STORE_MODULE)};
console.log(JSON.stringify(readLeaseStoreStatus({ dbPath: ${JSON.stringify(dbPath)} }).holds.flatMap((hold) => hold.semaphores.map((sem) => sem.name))));
`;
  const child = Bun.spawn([process.execPath, "-e", source], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, FACTORY_LEASE_DB: dbPath },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`observer exited ${code}: ${stderr}`);
  return JSON.parse(stdout.trim()) as string[];
}

function quote(value: string): string {
  return JSON.stringify(value);
}

describe("turn lease coverage", () => {
  it("holds the script lease for a dispatched dev-pipeline and passes lease env to its commands", async () => {
    const dir = makeTempDir("dev-pipeline-lease-");
    const dbPath = path.join(dir, "leases.sqlite");
    const started = path.join(dir, "started");
    const release = path.join(dir, "release");
    const tokenPath = path.join(dir, "token");
    const filePath = path.join(dir, "file");
    const { repo, goal } = setupFlowRepo({
      semaphores: [
        { name: "overall", max: 1 },
        { name: "script", max: 1 },
      ],
      limits: { overallSemaphore: "overall", scriptSemaphore: "script" },
      gates: [],
    });
    reposToClean.push(repo);
    setPipeline(
      repo,
      [
        `printf 'started\\n' > ${quote(started)}`,
        `printf '%s' "\${FACTORY_LEASE_TOKEN:-}" > ${quote(tokenPath)}`,
        `printf '%s' "\${FACTORY_LEASE_FILE:-}" > ${quote(filePath)}`,
        `while [ ! -f ${quote(release)} ]; do sleep 0.02; done`,
        `printf 'outcome: ok\\nsummary: pipeline finished under lease\\n' > "$FACTORY_CICD_OUTCOME_PATH"`,
      ].join("\n"),
    );
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
    await seedConcernRaise(repo, runtime, "dev-2", {
      kind: "failing",
      summary: "CI red",
    });
    await writeTask(runtime, task("dev-2"));
    const tasks = await runtime.store.listTasks();
    const records = await runtime.store.listRecords();
    const snapshot = derive(tasks, records, runtime.configs.process.flows);
    const concern = snapshot.cicdConcern;
    if (concern === undefined)
      throw new Error("expected a derived CI/CD concern");
    const state = slotTestState(runtime);
    try {
      await withLeaseDb(dbPath, async () => {
        try {
          const admitted = await admitAction(
            state,
            {
              kind: "dev-pipeline",
              slug: concern.slug,
              concernSeq: concern.concernSeq,
            },
            tasks,
            snapshot,
            { slugs: new Map(), gates: new Set() },
            0,
            records,
            new Set(),
          );
          expect(admitted).toBe(false);
          await waitFor(
            () => (fs.existsSync(started) ? true : undefined),
            "dev pipeline started",
          );
          expect(await observeHoldNames(dbPath)).toContain("script");
          expect(fs.readFileSync(tokenPath, "utf8")).not.toBe("");
          const leaseFile = fs.readFileSync(filePath, "utf8");
          expect(leaseFile).not.toBe("");
          expect(fs.existsSync(leaseFile)).toBe(true);
          fs.writeFileSync(release, "go\n");
          await Promise.all(
            [...state.running.values()].map((running) => running.promise),
          );
          expect(state.cicdPipelineFailed).toBeUndefined();
          expect(
            (await runtime.store.listRecords()).some(
              (record) => record.cicdPipeline?.outcome === "ok",
            ),
          ).toBe(true);
          expect(leaseHoldNames(dbPath)).toEqual([]);
        } finally {
          fs.writeFileSync(release, "go\n");
          await Promise.allSettled(
            [...state.running.values()].map((running) => running.promise),
          );
        }
      });
    } finally {
      cleanupFlowRepo(repo);
      reposToClean.pop();
    }
  });

  it("leases script phases across StepSlots and releases on agent switch and dispose", async () => {
    const dir = makeTempDir("step-lease-");
    const dbPath = path.join(dir, "leases.sqlite");
    const { repo, goal } = setupFlowRepo({
      git: false,
      semaphores: [
        { name: "overall", max: 1 },
        { name: "script", max: 1 },
        { name: "agent", max: 1 },
      ],
      limits: { overallSemaphore: "overall", scriptSemaphore: "script" },
      harnessSemaphores: { fake: "agent" },
      gates: [],
    });
    reposToClean.push(repo);
    const runtime = await makeRuntime(
      repo,
      goal,
      { fake: new FakeHarness({ id: "fake" }) },
      { prepareIntegrationCheckout: false },
    );
    const slots = new StepSlots(runtime, undefined);
    const target = resolveTurn(runtime, "implementer", "implementer");
    await withLeaseDb(dbPath, async () => {
      try {
        await slots.holdScript();
        expect(leaseHoldNames(dbPath)).toContain("script");
        const entered = await slots.enterAgent(target, () => {});
        expect(entered).toBe(true);
        expect(leaseHoldNames(dbPath).sort()).toEqual(["agent", "overall"]);
        await slots.enterScript();
        expect(leaseHoldNames(dbPath).sort()).toEqual(["script"]);
      } finally {
        slots.dispose();
      }
      expect(leaseHoldNames(dbPath)).toEqual([]);
    });
  });

  it("returns cancelled when a turn's lease wait is aborted", async () => {
    const dir = makeTempDir("turn-lease-abort-");
    const dbPath = path.join(dir, "leases.sqlite");
    const { repo, goal } = setupFlowRepo({
      git: false,
      semaphores: [{ name: "blocked", max: 1 }],
      gates: [],
    });
    reposToClean.push(repo);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(
      repo,
      goal,
      { fake: harness },
      { prepareIntegrationCheckout: false },
    );
    await withLeaseDb(dbPath, async () => {
      const hold = await acquireLease(
        {
          semaphores: [{ name: "blocked", max: 1, declaredIn: "run.yaml" }],
          priority: 0,
          waitLimitMs: 5000,
        },
        { dbPath },
      );
      const controller = new AbortController();
      try {
        const turn = runAgentTurn(runtime, {
          target: resolveTurn(runtime, "implementer", "implementer"),
          cwd: repo.dir,
          meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
          vars: implementerVars,
          expectation: "any",
          semaphores: ["blocked"],
          waitSignal: controller.signal,
        });
        await waitFor(
          () =>
            readLeaseStoreStatus({ dbPath }).waiting.some((entry) =>
              entry.semaphores.some((sem) => sem.name === "blocked"),
            )
              ? true
              : undefined,
          "turn lease waiter queued",
        );
        controller.abort();
        const result = await turn;
        expect(harness.calls).toHaveLength(0);
        expect(result.record.stop).toEqual({ kind: "cancelled" });
        expect(result.outcome).toBeUndefined();
      } finally {
        await hold.release();
      }
    });
  });

  it("returns an infra stop when a turn's lease wait limit expires", async () => {
    const dir = makeTempDir("turn-lease-timeout-");
    const dbPath = path.join(dir, "leases.sqlite");
    const { repo, goal } = setupFlowRepo({
      git: false,
      semaphores: [{ name: "blocked", max: 1 }],
      gates: [],
    });
    reposToClean.push(repo);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(
      repo,
      goal,
      { fake: harness },
      { prepareIntegrationCheckout: false },
    );
    await withLeaseDb(dbPath, async () => {
      const hold = await acquireLease(
        {
          semaphores: [{ name: "blocked", max: 1, declaredIn: "run.yaml" }],
          priority: 0,
          waitLimitMs: 5000,
        },
        { dbPath },
      );
      try {
        const result = await runAgentTurn(runtime, {
          target: resolveTurn(runtime, "implementer", "implementer"),
          cwd: repo.dir,
          meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
          vars: implementerVars,
          expectation: "any",
          semaphores: ["blocked"],
          leaseWaitMs: 120,
        });
        expect(harness.calls).toHaveLength(0);
        expect(result.record.stop).toMatchObject({
          kind: "infra",
          cause: "lease-wait",
        });
        const details =
          result.record.stop?.kind === "infra"
            ? (result.record.stop.details ?? "")
            : "";
        expect(details).toContain("lease wait timed out after 120ms");
        expect(result.outcome).toBeUndefined();
      } finally {
        await hold.release();
      }
    });
  });
});
