import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  acquireLease,
  CONTAINER_LEASE_FILE,
  LEASE_FILE_ENV,
  LEASE_TOKEN_ENV,
  LeaseWaitTimeoutError,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import { Semaphores } from "../../src/core/semaphores.js";
import {
  GATE_SEMAPHORE_TIER,
  TURN_SEMAPHORE_TIER,
} from "../../src/core/semaphores-types.js";
import { runDeclaredGate } from "../../src/kernel/gates.js";
import {
  readLine,
  spawnBun,
  waitFor,
  withLeaseDb,
} from "../helpers/lease-process.js";

const STORE_MODULE = path.resolve(
  import.meta.dir,
  "../../src/core/lease-store.ts",
);
const BWRAP = Bun.which("bwrap");
const ENV_BIN = Bun.which("env");

const tempDirs: string[] = [];
const spawned: ReturnType<typeof Bun.spawn>[] = [];

function makeTempDir(prefix = "lease-nested-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function countHeld(dbPath: string, name: string): number {
  return readLeaseStoreStatus({ dbPath }).holds.filter((hold) =>
    hold.semaphores.some((sem) => sem.name === name),
  ).length;
}

/** Writes a tiny script that leases `names` against `dbPath` and prints JSON summary. */
function writeLeaseScript(
  dir: string,
  fileName: string,
  dbPath: string,
  names: readonly string[],
  waitLimitMs = 1_500,
  options: { scope?: string; declaredIn?: string; tier?: number } = {},
): string {
  const scriptPath = path.join(dir, fileName);
  const sems = names.map((name) => ({
    name,
    max: 1,
    scope: options.scope,
    declaredIn: options.declaredIn ?? "script.yaml",
    tier: options.tier,
  }));
  fs.writeFileSync(
    scriptPath,
    `
import { acquireLease, readLeaseStoreStatus } from ${JSON.stringify(STORE_MODULE)};
const dbPath = ${JSON.stringify(dbPath)};
const lease = await acquireLease(
  {
    semaphores: ${JSON.stringify(sems)},
    priority: 0,
    waitLimitMs: ${waitLimitMs},
  },
  { dbPath, pollMs: 10 },
);
const counts = Object.fromEntries(
  ${JSON.stringify(names)}.map((name) => [
    name,
    readLeaseStoreStatus({ dbPath }).holds.filter((h) =>
      h.semaphores.some((s) => s.name === name),
    ).length,
  ]),
);
console.log(JSON.stringify({
  nested: lease.nested,
  covered: lease.coveredSemaphores.map((s) => s.name),
  acquired: lease.semaphores.map((s) => s.name),
  counts,
  holds: readLeaseStoreStatus({ dbPath }).holds.flatMap((h) => h.semaphores),
  waitMs: lease.waitMs,
  hasTokenEnv: Boolean(process.env[${JSON.stringify(LEASE_TOKEN_ENV)}]),
  hasFileEnv: Boolean(process.env[${JSON.stringify(LEASE_FILE_ENV)}]),
  pidNs: await import("node:fs").then((fs) => {
    try { return fs.readlinkSync("/proc/self/ns/pid"); } catch { return undefined; }
  }),
}));
await lease.release();
`,
  );
  return scriptPath;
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
    const dir = tempDirs.pop()!;
    removeTreeSync(dir);
  }
});

describe("nested lease recognition through token, ancestry and container mount", () => {
  it("runs a kernel gate (max 1) whose script leases the same semaphore once via token", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "leases.sqlite");
    const script = writeLeaseScript(dir, "child.ts", dbPath, ["solo"]);
    const sems = new Semaphores([{ name: "solo", max: 1 }]);

    const { check, res } = await withLeaseDb(dbPath, () =>
      runDeclaredGate(
        dir,
        {
          id: "token-gate",
          command: `${shellQuote(process.execPath)} ${shellQuote(script)}`,
          semaphores: ["solo"],
          timeoutSec: 10,
        },
        sems,
      ),
    );

    expect(res.code).toBe(0);
    expect(check.ok).toBe(true);
    const parsed = JSON.parse(res.stdout.trim()) as {
      nested: boolean;
      covered: string[];
      acquired: string[];
      counts: Record<string, number>;
      hasTokenEnv: boolean;
    };
    expect(parsed.hasTokenEnv).toBe(true);
    expect(parsed.nested).toBe(true);
    expect(parsed.covered).toEqual(["solo"]);
    expect(parsed.acquired).toEqual([]);
    expect(parsed.counts.solo).toBe(1);
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });

  it.skipIf(!ENV_BIN)(
    "recognises the outer kernel gate lease by process ancestry with a cleared environment",
    async () => {
      const dir = makeTempDir();
      const dbPath = path.join(dir, "leases.sqlite");
      const script = writeLeaseScript(dir, "cleared.ts", dbPath, ["solo"]);
      const sems = new Semaphores([{ name: "solo", max: 1 }]);

      const { check, res } = await withLeaseDb(dbPath, () =>
        runDeclaredGate(
          dir,
          {
            id: "cleared-env-gate",
            command: `${shellQuote(ENV_BIN!)} -i PATH=${shellQuote(process.env.PATH ?? "/usr/bin:/bin")} HOME=${shellQuote(dir)} ${shellQuote(process.execPath)} ${shellQuote(script)}`,
            semaphores: ["solo"],
            timeoutSec: 10,
          },
          sems,
        ),
      );

      expect(res.code).toBe(0);
      expect(check.ok).toBe(true);
      const parsed = JSON.parse(res.stdout.trim()) as {
        nested: boolean;
        covered: string[];
        acquired: string[];
        counts: Record<string, number>;
        hasTokenEnv: boolean;
        hasFileEnv: boolean;
      };
      expect(parsed.hasTokenEnv).toBe(false);
      expect(parsed.hasFileEnv).toBe(false);
      expect(parsed.nested).toBe(true);
      expect(parsed.covered).toEqual(["solo"]);
      expect(parsed.acquired).toEqual([]);
      expect(parsed.counts.solo).toBe(1);
      expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
    },
  );

  it.skipIf(!BWRAP)(
    "recognises the outer kernel gate lease from a mounted file inside a bwrap PID namespace with cleared env",
    async () => {
      const dir = makeTempDir();
      const dbPath = path.join(dir, "leases.sqlite");
      const script = writeLeaseScript(dir, "container.ts", dbPath, ["solo"]);
      const sems = new Semaphores([{ name: "solo", max: 1 }]);
      const hostPidNs = fs.readlinkSync("/proc/self/ns/pid");

      const command = [
        shellQuote(BWRAP!),
        "--ro-bind / /",
        "--bind",
        shellQuote(dir),
        shellQuote(dir),
        "--dev /dev",
        "--proc /proc",
        "--unshare-pid",
        "--clearenv",
        "--die-with-parent",
        "--ro-bind",
        `"$${LEASE_FILE_ENV}"`,
        shellQuote(CONTAINER_LEASE_FILE),
        "--",
        shellQuote(process.execPath),
        shellQuote(script),
      ].join(" ");

      const { check, res } = await withLeaseDb(dbPath, () =>
        runDeclaredGate(
          dir,
          {
            id: "bwrap-gate",
            command,
            semaphores: ["solo"],
            timeoutSec: 15,
          },
          sems,
        ),
      );

      expect(res.code).toBe(0);
      expect(check.ok).toBe(true);
      const parsed = JSON.parse(res.stdout.trim()) as {
        nested: boolean;
        covered: string[];
        acquired: string[];
        counts: Record<string, number>;
        hasTokenEnv: boolean;
        hasFileEnv: boolean;
        pidNs: string;
      };
      expect(parsed.pidNs).toBeDefined();
      expect(parsed.pidNs).not.toBe(hostPidNs);
      expect(parsed.hasTokenEnv).toBe(false);
      expect(parsed.hasFileEnv).toBe(false);
      expect(parsed.nested).toBe(true);
      expect(parsed.covered).toEqual(["solo"]);
      expect(parsed.acquired).toEqual([]);
      expect(parsed.counts.solo).toBe(1);
      expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
    },
  );
});

describe("nested lease missing-only waits, isolation and stale tokens", () => {
  it("waits only for the missing semaphore and keeps the outer lease held on release", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "leases.sqlite");
    const outer = await acquireLease(
      {
        semaphores: [
          {
            name: "turn",
            max: 1,
            declaredIn: "run.yaml",
            tier: TURN_SEMAPHORE_TIER,
          },
        ],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10, writeLeaseFile: true },
    );
    const blocker = await acquireLease(
      {
        semaphores: [
          {
            name: "gate",
            max: 1,
            declaredIn: "repo.yaml",
            tier: GATE_SEMAPHORE_TIER,
          },
        ],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10 },
    );

    let nestedGranted = false;
    const nestedPromise = acquireLease(
      {
        semaphores: [
          {
            name: "turn",
            max: 1,
            declaredIn: "run.yaml",
            tier: TURN_SEMAPHORE_TIER,
          },
          {
            name: "gate",
            max: 1,
            declaredIn: "repo.yaml",
            tier: GATE_SEMAPHORE_TIER,
          },
        ],
        priority: 0,
        waitLimitMs: 5_000,
      },
      { dbPath, pollMs: 10, env: outer.env() },
    ).then((lease) => {
      nestedGranted = true;
      return lease;
    });

    await waitFor(
      () =>
        readLeaseStoreStatus({ dbPath }).waiting.length === 1
          ? true
          : undefined,
      "nested lease waiting only on gate",
    );
    expect(nestedGranted).toBe(false);
    expect(countHeld(dbPath, "turn")).toBe(1);
    const waitingRow = readLeaseStoreStatus({ dbPath }).waiting[0]!;
    expect(waitingRow.semaphores.map((s) => s.name)).toEqual(["gate"]);

    await blocker.release();
    const nested = await nestedPromise;
    expect(nestedGranted).toBe(true);
    expect(nested.nested).toBe(true);
    expect(nested.coveredSemaphores.map((s) => s.name)).toEqual(["turn"]);
    expect(nested.semaphores.map((s) => s.name)).toEqual(["gate"]);
    expect(countHeld(dbPath, "turn")).toBe(1);
    expect(countHeld(dbPath, "gate")).toBe(1);

    await nested.release();
    expect(countHeld(dbPath, "turn")).toBe(1);
    expect(countHeld(dbPath, "gate")).toBe(0);

    await outer.release();
    expect(countHeld(dbPath, "turn")).toBe(0);
    expect(outer.leaseFile).toBeDefined();
    expect(fs.existsSync(outer.leaseFile!)).toBe(false);
  });

  it.skipIf(!ENV_BIN)(
    "isolates concurrent gates in one kernel process so cleared-env children cannot steal a sibling lease",
    async () => {
      const dir = makeTempDir();
      const dbPath = path.join(dir, "leases.sqlite");
      const readyFile = path.join(dir, "ready");
      const releaseFile = path.join(dir, "go");
      const scriptA = writeLeaseScript(dir, "a.ts", dbPath, ["sem-b"], 150, {
        tier: 10,
      });
      const sems = new Semaphores([
        { name: "sem-a", max: 1 },
        { name: "sem-b", max: 1 },
      ]);

      await withLeaseDb(dbPath, async () => {
        const gateB = runDeclaredGate(
          dir,
          {
            id: "gate-b",
            command: `touch ${shellQuote(readyFile)}; while [ ! -f ${shellQuote(releaseFile)} ]; do sleep 0.02; done`,
            semaphores: ["sem-b"],
            timeoutSec: 10,
          },
          sems,
        );
        await waitFor(
          () => (fs.existsSync(readyFile) ? true : undefined),
          "gate-b holding sem-b",
        );

        const gateA = await runDeclaredGate(
          dir,
          {
            id: "gate-a",
            command: `${shellQuote(ENV_BIN!)} -i PATH=${shellQuote(process.env.PATH ?? "/usr/bin:/bin")} HOME=${shellQuote(dir)} ${shellQuote(process.execPath)} ${shellQuote(scriptA)}`,
            semaphores: ["sem-a"],
            timeoutSec: 10,
          },
          sems,
        );
        fs.writeFileSync(releaseFile, "ok\n");
        const finishedB = await gateB;

        expect(finishedB.res.code).toBe(0);
        expect(gateA.res.code).not.toBe(0);
        expect(gateA.res.stderr).toContain("LeaseWaitTimeoutError");
      });
    },
  );

  it("does not honour a dead outer lease token", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "leases.sqlite");
    const holderScript = `
      import { acquireLease } from ${JSON.stringify(STORE_MODULE)};
      const lease = await acquireLease(
        { semaphores: [{ name: "stale", max: 1, declaredIn: "old.yaml" }], priority: 0, waitLimitMs: 1000 },
        { dbPath: ${JSON.stringify(dbPath)}, pollMs: 10 },
      );
      console.log("TOKEN:" + lease.token);
      setInterval(() => {}, 60_000);
    `;
    const deadHolder = spawnBun(holderScript, spawned);
    const tokenLine = await readLine(
      deadHolder.stdout as ReadableStream<Uint8Array>,
      "TOKEN:",
    );
    const staleToken = tokenLine.slice("TOKEN:".length);
    deadHolder.kill("SIGKILL");
    await deadHolder.exited;

    const liveHolder = await acquireLease(
      {
        semaphores: [{ name: "stale", max: 1, declaredIn: "live.yaml" }],
        priority: 0,
        waitLimitMs: 1_000,
      },
      { dbPath, pollMs: 10 },
    );

    await expect(
      acquireLease(
        {
          semaphores: [{ name: "stale", max: 1, declaredIn: "child.yaml" }],
          priority: 0,
          waitLimitMs: 120,
        },
        {
          dbPath,
          pollMs: 10,
          env: { [LEASE_TOKEN_ENV]: staleToken },
        },
      ),
    ).rejects.toBeInstanceOf(LeaseWaitTimeoutError);

    await liveHolder.release();
  });
});
