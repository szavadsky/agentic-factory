import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { childEnv } from "../../src/core/env.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  acquireLease,
  readLeaseStoreStatus,
  repoLeaseScope,
} from "../../src/core/lease-store.js";
import type { Lease } from "../../src/core/lease-store-types.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { withScriptSlot } from "../../src/kernel/flow.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { runGates } from "../../src/kernel/gates.js";
import { acquireAgentSlot } from "../../src/kernel/turn-slots.js";
import { spawnBun, waitFor, withLeaseDb } from "../helpers/lease-process.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { implementerVars } from "./tier-fallback-helpers.js";

const modulePath = (rel: string): string => path.resolve(import.meta.dir, rel);
const STORE_MODULE = modulePath("../../src/core/lease-store.ts");
const SEMAPHORES_MODULE = modulePath("../../src/core/semaphores.ts");
const GATES_MODULE = modulePath("../../src/kernel/gates.ts");
const CONFIG_MODULE = modulePath("../../src/kernel/config.ts");
const SEMAPHORE_LEASES_MODULE = modulePath(
  "../../src/kernel/semaphore-leases.ts",
);

const tempDirs: string[] = [];
const spawned: ReturnType<typeof Bun.spawn>[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (spawned.length > 0) {
    const child = spawned.pop()!;
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
  }
  while (tempDirs.length > 0) {
    removeTreeSync(tempDirs.pop()!);
  }
});

async function streamText(stream: unknown): Promise<string> {
  if (!(stream instanceof ReadableStream)) return "";
  return await new Response(stream).text();
}

function runChildScript(
  script: string,
  cwd: string,
  env: Record<string, string>,
): ReturnType<typeof Bun.spawn> {
  return Bun.spawn([process.execPath, script], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function childOutput(
  child: ReturnType<typeof Bun.spawn>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const [stdout, stderr, code] = await Promise.all([
    streamText(child.stdout),
    streamText(child.stderr),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

function writeGateScript(
  dir: string,
  name: string,
  semaphores: string[],
): string {
  const file = path.join(dir, `${name}.ts`);
  fs.writeFileSync(
    file,
    `
import fs from "node:fs";
import { loadConfigs } from ${JSON.stringify(CONFIG_MODULE)};
import { configuredSemaphoreLease } from ${JSON.stringify(
      SEMAPHORE_LEASES_MODULE,
    )};
import { Semaphores } from ${JSON.stringify(SEMAPHORES_MODULE)};
import { runDeclaredGate } from ${JSON.stringify(GATES_MODULE)};
const sems = new Semaphores(${JSON.stringify(
      semaphores.map((sem) => ({ name: sem, max: 1 })),
    )});
const configs = loadConfigs(process.cwd());
const { check, res } = await runDeclaredGate(
  process.cwd(),
  {
    id: ${JSON.stringify(name)},
    command: ${JSON.stringify(`echo ${name.toUpperCase()}-OK`)},
    semaphores: ${JSON.stringify(semaphores)},
    timeoutSec: 10,
  },
  sems,
  undefined,
  undefined,
  undefined,
  5000,
  {
    declaredIn: configs.files?.repo,
    resolve: (name) => configuredSemaphoreLease(name, configs, process.cwd()),
  },
);
const file = process.env.FACTORY_LEASE_FILE;
console.log(JSON.stringify({
  ok: check.ok,
  code: res.code,
  stdout: res.stdout.trim(),
  hasToken: Boolean(process.env.FACTORY_LEASE_TOKEN),
  fileExists: file !== undefined && fs.existsSync(file),
}));
`,
  );
  return file;
}

function turnSemaphoreConfig(extraSemaphores: string[] = []) {
  return {
    semaphores: [
      { name: "overall", max: 1 },
      { name: "agent-sem", max: 1 },
      ...extraSemaphores.map((name) => ({ name, max: 1 })),
    ],
    repoSemaphores: [{ name: "step-sem", max: 1 }],
    limits: { overallSemaphore: "overall" },
    harnessSemaphores: { fake: "agent-sem" },
    gates: [],
    git: false as const,
  };
}

describe("kernel turn leases", () => {
  it("holds a machine-wide declared lease another process sees and waits on", async () => {
    const dir = makeTempDir("turn-lease-visible-");
    const dbPath = path.join(dir, "leases.sqlite");
    const { repo, goal } = setupFlowRepo(turnSemaphoreConfig());
    const harness = new FakeHarness({ id: "fake" });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    harness.script(async (req, ctx) => {
      started.resolve();
      await release.promise;
      ctx.writeOutcome(
        outcome({ ending: { ending: "integrate" }, summary: "done" }),
      );
      return fakeTurnResult(req);
    });
    const runtime = await makeRuntime(
      repo,
      goal,
      { fake: harness },
      { prepareIntegrationCheckout: false },
    );
    try {
      await withLeaseDb(dbPath, async () => {
        const slot = await acquireAgentSlot(
          runtime,
          resolveTurn(runtime, "implementer", "implementer"),
          ["step-sem"],
        );
        if (slot === undefined) throw new Error("agent slot not granted");
        const turn = runAgentTurn(runtime, {
          target: slot.target,
          cwd: repo.dir,
          meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
          vars: implementerVars,
          expectation: "any",
          semaphores: ["step-sem"],
          tierSlots: slot,
        });
        try {
          await started.promise;
          const observerSource = `
import { acquireLease, readLeaseStoreStatus } from ${JSON.stringify(STORE_MODULE)};
const dbPath = ${JSON.stringify(dbPath)};
const before = readLeaseStoreStatus({ dbPath }).holds.map((hold) =>
  hold.semaphores.map((sem) => ({
    name: sem.name,
    scope: sem.scope,
    max: sem.max,
    declaredIn: sem.declaredIn,
  })),
);
const lease = await acquireLease(
  {
    semaphores: [{ name: "overall", max: 1, declaredIn: "run.yaml" }],
    priority: 0,
    waitLimitMs: 5000,
  },
  { dbPath, pollMs: 10 },
);
console.log(JSON.stringify({ before, acquired: true }));
await lease.release();
`;
          const child = spawnBun(observerSource, spawned, {
            FACTORY_LEASE_DB: dbPath,
          });
          await waitFor(
            () =>
              readLeaseStoreStatus({ dbPath }).waiting.some((entry) =>
                entry.semaphores.some((sem) => sem.name === "overall"),
              )
                ? true
                : undefined,
            "another process waits for the turn's overall lease",
          );
          const held = readLeaseStoreStatus({ dbPath }).holds;
          const names = new Set(
            held.flatMap((entry) => entry.semaphores.map((sem) => sem.name)),
          );
          expect(names).toEqual(new Set(["overall", "step-sem", "agent-sem"]));
          const step = held
            .flatMap((entry) => entry.semaphores)
            .find((sem) => sem.name === "step-sem");
          expect(step?.scope).toBe(repoLeaseScope(repo.dir));
          expect(step?.max).toBe(1);
          release.resolve();
          await turn;
          const result = await childOutput(child);
          expect(result.code).toBe(0);
          const parsed = JSON.parse(result.stdout.trim()) as {
            before: { name: string; scope: string; max: number }[][];
            acquired: boolean;
          };
          const seen = parsed.before.flat().map((sem) => sem.name);
          expect(seen).toEqual(
            expect.arrayContaining(["overall", "step-sem", "agent-sem"]),
          );
          expect(parsed.acquired).toBe(true);
        } finally {
          release.resolve();
          slot.release();
        }
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("holds a declared script lease for the script-only phase", async () => {
    const dir = makeTempDir("script-lease-visible-");
    const dbPath = path.join(dir, "leases.sqlite");
    const { repo, goal } = setupFlowRepo({
      ...turnSemaphoreConfig(),
      limits: { overallSemaphore: "overall", scriptSemaphore: "script" },
      semaphores: [
        { name: "overall", max: 1 },
        { name: "script", max: 1 },
      ],
    });
    const runtime = await makeRuntime(
      repo,
      goal,
      { fake: new FakeHarness({ id: "fake" }) },
      { prepareIntegrationCheckout: false },
    );
    try {
      await withLeaseDb(dbPath, async () => {
        const held = await withScriptSlot(runtime, undefined, async () => {
          return readLeaseStoreStatus({ dbPath }).holds.flatMap((entry) =>
            entry.semaphores.map((sem) => ({
              name: sem.name,
              max: sem.max,
              scope: sem.scope,
            })),
          );
        });
        expect(held).toContainEqual({
          name: "script",
          max: 1,
          scope: "machine",
        });
        expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("nests a gate lease under the turn and waits only for missing capacity", async () => {
    const dir = makeTempDir("turn-gate-nest-");
    const dbPath = path.join(dir, "leases.sqlite");
    const { repo, goal } = setupFlowRepo(
      turnSemaphoreConfig(["gate-sem", "free-gate"]),
    );
    const harness = new FakeHarness({ id: "fake" });
    const started = Promise.withResolvers<void>();
    const runFree = Promise.withResolvers<void>();
    const runNested = Promise.withResolvers<void>();
    const freeResult = Promise.withResolvers<{
      code: number;
      stdout: string;
      stderr: string;
    }>();
    const nestedResult = Promise.withResolvers<{
      code: number;
      stdout: string;
      stderr: string;
    }>();
    const freeScript = writeGateScript(dir, "free-gate", ["free-gate"]);
    const nestedScript = writeGateScript(dir, "nested-gate", [
      "step-sem",
      "gate-sem",
    ]);
    harness.script(async (req, ctx) => {
      started.resolve();
      await runFree.promise;
      freeResult.resolve(
        await childOutput(runChildScript(freeScript, repo.dir, childEnv())),
      );
      await runNested.promise;
      nestedResult.resolve(
        await childOutput(runChildScript(nestedScript, repo.dir, childEnv())),
      );
      ctx.writeOutcome(
        outcome({ ending: { ending: "integrate" }, summary: "done" }),
      );
      return fakeTurnResult(req);
    });
    const runtime = await makeRuntime(
      repo,
      goal,
      { fake: harness },
      { prepareIntegrationCheckout: false },
    );
    let blocker: Lease | undefined;
    try {
      await withLeaseDb(dbPath, async () => {
        blocker = await acquireLease(
          {
            semaphores: [{ name: "gate-sem", max: 1, declaredIn: "run.yaml" }],
            priority: 0,
            waitLimitMs: 5000,
          },
          { dbPath },
        );
        const slot = await acquireAgentSlot(
          runtime,
          resolveTurn(runtime, "implementer", "implementer"),
          ["step-sem"],
        );
        if (slot === undefined) throw new Error("agent slot not granted");
        const turn = runAgentTurn(runtime, {
          target: slot.target,
          cwd: repo.dir,
          meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
          vars: implementerVars,
          expectation: "any",
          semaphores: ["step-sem"],
          tierSlots: slot,
        });
        try {
          await started.promise;
          runFree.resolve();
          const free = await freeResult.promise;
          expect(free.code).toBe(0);
          const freeParsed = JSON.parse(free.stdout.trim()) as {
            ok: boolean;
            code: number;
            stdout: string;
            hasToken: boolean;
            fileExists: boolean;
          };
          expect(freeParsed).toMatchObject({
            ok: true,
            code: 0,
            stdout: "FREE-GATE-OK",
            hasToken: true,
            fileExists: true,
          });
          const heldDuringFree = readLeaseStoreStatus({ dbPath }).holds.flatMap(
            (entry) => entry.semaphores.map((sem) => sem.name),
          );
          expect(heldDuringFree).toEqual(
            expect.arrayContaining(["overall", "step-sem", "agent-sem"]),
          );

          runNested.resolve();
          await waitFor(() => {
            const waiting = readLeaseStoreStatus({ dbPath }).waiting;
            return waiting.length === 1 ? waiting : undefined;
          }, "nested gate waits for only gate-sem");
          const status = readLeaseStoreStatus({ dbPath });
          expect(status.waiting[0]?.semaphores.map((sem) => sem.name)).toEqual([
            "gate-sem",
          ]);
          expect(
            status.holds.filter((entry) =>
              entry.semaphores.some((sem) => sem.name === "step-sem"),
            ),
          ).toHaveLength(1);
          await blocker.release();
          blocker = undefined;
          const nested = await nestedResult.promise;
          expect(nested.code).toBe(0);
          const nestedParsed = JSON.parse(nested.stdout.trim()) as {
            ok: boolean;
            code: number;
            stdout: string;
            hasToken: boolean;
            fileExists: boolean;
          };
          expect(nestedParsed).toMatchObject({
            ok: true,
            code: 0,
            stdout: "NESTED-GATE-OK",
            hasToken: true,
            fileExists: true,
          });
          await turn;
        } finally {
          await blocker?.release();
          blocker = undefined;
          slot.release();
        }
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("runs a gate sharing the script turn's semaphore without waiting for it", async () => {
    const dir = makeTempDir("script-gate-share-");
    const dbPath = path.join(dir, "leases.sqlite");
    const { repo, goal } = setupFlowRepo({
      semaphores: [
        { name: "overall", max: 1 },
        { name: "script", max: 1 },
        { name: "gate-sem", max: 1 },
      ],
      limits: { overallSemaphore: "overall", scriptSemaphore: "script" },
      gates: [
        {
          id: "shared-gate",
          command: "echo SHARED-GATE-OK",
          semaphores: ["script", "gate-sem"],
          timeoutSec: 10,
        },
      ],
      git: false as const,
    });
    const runtime = await makeRuntime(
      repo,
      goal,
      { fake: new FakeHarness({ id: "fake" }) },
      { prepareIntegrationCheckout: false },
    );
    let blocker: Lease | undefined;
    try {
      await withLeaseDb(dbPath, async () => {
        blocker = await acquireLease(
          {
            semaphores: [{ name: "gate-sem", max: 1, declaredIn: "run.yaml" }],
            priority: 0,
            waitLimitMs: 5000,
          },
          { dbPath },
        );
        const checks = await withScriptSlot(runtime, undefined, async () => {
          const gates = runGates(runtime, repo.dir);
          await waitFor(() => {
            const waiting = readLeaseStoreStatus({ dbPath }).waiting;
            return waiting.length === 1 ? waiting : undefined;
          }, "shared gate waits only for gate-sem");
          const status = readLeaseStoreStatus({ dbPath });
          expect(status.waiting[0]?.semaphores.map((sem) => sem.name)).toEqual([
            "gate-sem",
          ]);
          await blocker?.release();
          blocker = undefined;
          return gates;
        });
        expect(checks.map((check) => check.ok)).toEqual([true]);
        expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
      });
    } finally {
      await blocker?.release();
      blocker = undefined;
      cleanupFlowRepo(repo);
    }
  });
});
