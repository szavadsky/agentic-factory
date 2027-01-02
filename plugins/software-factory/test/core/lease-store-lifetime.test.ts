import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { parseCliArgs } from "../../src/cli/dispatch/args.js";
import { leaseCommand, scriptOwnerPid } from "../../src/cli/commands/lease.js";
import {
  acquireLease,
  LeaseLostError,
  LeaseWaitTimeoutError,
  readLeaseStoreStatus,
  releaseLeaseById,
} from "../../src/core/lease-store.js";
import type {
  LeaseOsProbes,
  LeaseRequest,
} from "../../src/core/lease-store-types.js";
import { logger } from "../../src/core/logger.js";
import { linuxOs } from "../../src/core/os/linux.js";
import { readLine, waitFor, withLeaseDb } from "../helpers/lease-process.js";
import { makeTmp } from "../helpers/tmp.js";
import { errno, primitives } from "./os-test-helpers.js";

function makeDbPath(): string {
  return path.join(makeTmp("lease-lifetime-"), "leases.sqlite");
}

function request(max = 1, allSlots = false): LeaseRequest {
  return {
    semaphores: [{ name: "life", max, declaredIn: "repo.yaml", allSlots }],
    priority: 0,
    waitLimitMs: 30_000,
  };
}

function expiresAt(dbPath: string): number {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (
      db.query("SELECT expires_at FROM leases").get() as { expires_at: number }
    ).expires_at;
  } finally {
    db.close();
  }
}

/** Replaces `Worker` while `body` runs, with one driven by `onStart`. */
async function withWorker(
  onStart: (worker: FakeWorker, start: { id: number }) => void,
  body: () => Promise<void>,
): Promise<void> {
  const real = globalThis.Worker;
  globalThis.Worker = class extends FakeWorker {
    postMessage(start: { id: number }): void {
      queueMicrotask(() => onStart(this, start));
    }
  } as unknown as typeof Worker;
  try {
    await body();
  } finally {
    globalThis.Worker = real;
  }
}

class FakeWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  private closed: (() => void)[] = [];
  addEventListener(_type: "close", listener: () => void): void {
    this.closed.push(listener);
  }
  terminate(): void {
    for (const listener of this.closed.splice(0)) listener();
  }
  ref(): void {}
  unref(): void {}
}

describe("lease heartbeat without a worker", () => {
  const failures = {
    "the constructor throws": async (body: () => Promise<void>) => {
      const real = globalThis.Worker;
      globalThis.Worker = class {
        constructor() {
          throw new Error("no threads");
        }
      } as unknown as typeof Worker;
      try {
        await body();
      } finally {
        globalThis.Worker = real;
      }
    },
    "the module fails to load": (body: () => Promise<void>) =>
      withWorker(
        (worker) => worker.onerror?.({ message: "load failed" }),
        body,
      ),
  };
  for (const [name, broken] of Object.entries(failures)) {
    it(`renews on the owning thread when ${name}`, async () => {
      const dbPath = makeDbPath();
      await broken(async () => {
        await using _lease = await acquireLease(request(), {
          dbPath,
          heartbeatTtlMs: 150,
        });
        const granted = expiresAt(dbPath);
        await waitFor(
          () => (expiresAt(dbPath) > granted + 150 ? true : undefined),
          "renewal on the owning thread",
        );
      });
    });
  }
});

describe("lease hand-out", () => {
  const releaseThenReady =
    (dbPath: string, times: { left: number }) =>
    (worker: FakeWorker, start: { id: number }) => {
      if (times.left > 0) {
        times.left -= 1;
        releaseLeaseById(start.id, { dbPath });
      }
      worker.onmessage?.({ data: { type: "ready" } });
    };

  it("fails instead of handing out an own row removed before hand-out", async () => {
    const dbPath = makeDbPath();
    const leaseFile = path.join(path.dirname(dbPath), "token.json");
    await withWorker(releaseThenReady(dbPath, { left: 1 }), async () => {
      await expect(
        acquireLease(request(), { dbPath, writeLeaseFile: leaseFile }),
      ).rejects.toBeInstanceOf(LeaseLostError);
    });
    expect(fs.existsSync(leaseFile)).toBe(false);
  });

  it("plans again when the joined row is released before hand-out", async () => {
    const dbPath = makeDbPath();
    const owner = await acquireLease(request(), { dbPath });
    await withWorker(releaseThenReady(dbPath, { left: 1 }), async () => {
      await using joined = await acquireLease(request(), {
        dbPath,
        joinOwner: true,
      });
      expect(joined.id).not.toBe(owner.id);
      expect(readLeaseStoreStatus({ dbPath }).holds.map((h) => h.id)).toEqual([
        joined.id,
      ]);
    });
    await owner.release();
  });

  it("keeps the joined row when publishing the joiner's lease file fails", async () => {
    const dbPath = makeDbPath();
    const blocker = path.join(path.dirname(dbPath), "file");
    fs.writeFileSync(blocker, "");
    await using owner = await acquireLease(request(), { dbPath });
    await expect(
      acquireLease(request(), {
        dbPath,
        joinOwner: true,
        writeLeaseFile: path.join(blocker, "token.json"),
      }),
    ).rejects.toThrow();
    expect(readLeaseStoreStatus({ dbPath }).holds.map((h) => h.id)).toEqual([
      owner.id,
    ]);
  });

  it("does not join an ordinary row to satisfy an allSlots request", async () => {
    const dbPath = makeDbPath();
    await using _own = await acquireLease(request(2), { dbPath });
    await using _peer = await acquireLease(request(2), {
      dbPath,
      env: {},
    });
    await expect(
      acquireLease(
        { ...request(2, true), waitLimitMs: 0 },
        { dbPath, joinOwner: true },
      ),
    ).rejects.toBeInstanceOf(LeaseWaitTimeoutError);
  });

  it("leaves no queued row behind when a wait throws", async () => {
    const dbPath = makeDbPath();
    const holder = await acquireLease(request(), { dbPath });
    await expect(
      acquireLease(request(), {
        dbPath,
        onWait: () => {
          throw new Error("wait log unwritable");
        },
      }),
    ).rejects.toThrow("wait log unwritable");
    await holder.release();
    expect(readLeaseStoreStatus({ dbPath })).toMatchObject({
      holds: [],
      waiting: [],
    });
  });

  it("does not start a command whose signal arrived during the hand-out", async () => {
    const dbPath = makeDbPath();
    const marker = path.join(path.dirname(dbPath), "ran");
    const run = parseCliArgs([
      "lease",
      "run",
      "--semaphore",
      "signal=1",
      "--",
      process.execPath,
      "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`,
    ]);
    await withWorker(
      (worker) => {
        process.emit("SIGTERM");
        worker.onmessage?.({ data: { type: "ready" } });
      },
      () =>
        withLeaseDb(dbPath, async () => {
          expect(await leaseCommand(run)).toBe(143);
        }),
    );
    expect(fs.existsSync(marker)).toBe(false);
    expect(readLeaseStoreStatus({ dbPath }).holds).toEqual([]);
  });

  it.skipIf(process.platform !== "linux")(
    "frees the lease of a killed owner nobody has reaped",
    async () => {
      // The shell's child stays a zombie: the `sleep` it became never reaps.
      const parent = Bun.spawn(
        ["sh", "-c", "sleep 600 & echo $!; exec sleep 600"],
        { stdout: "pipe" },
      );
      try {
        const pid = Number(await readLine(parent.stdout, ""));
        const dbPath = makeDbPath();
        const owned = await acquireLease(request(), {
          dbPath,
          pid,
          heartbeatTtlMs: false,
        });
        process.kill(pid, "SIGKILL");
        await using next = await acquireLease(request(), { dbPath });
        expect(next.id).not.toBe(owned.id);
      } finally {
        parent.kill("SIGKILL");
        await parent.exited;
      }
    },
  );

  it("takes a script's lease for the parent of bun's Windows launcher", () => {
    const windows = {
      platform: "windows" as const,
      processLineage: () => undefined,
      processes: () => [
        { pid: 10, ppid: 4, pgid: 10, name: "pwsh.exe" },
        { pid: 20, ppid: 10, pgid: 20, name: "factory.exe" },
      ],
    };
    expect(scriptOwnerPid(20, windows)).toBe(10);
    expect(scriptOwnerPid(10, windows)).toBe(10);
  });

  it("only warns when a holder without a loss callback loses its row", async () => {
    const dbPath = makeDbPath();
    const warn = spyOn(logger, "warn");
    const exitCode = process.exitCode;
    try {
      await using lease = await acquireLease(request(), {
        dbPath,
        heartbeatTtlMs: 100,
      });
      releaseLeaseById(lease.id, { dbPath });
      await waitFor(
        () =>
          warn.mock.calls.some(([line]) =>
            String(line).includes(`lease ${lease.id} lost`),
          )
            ? true
            : undefined,
        "loss warning",
      );
      expect(process.exitCode).toBe(exitCode);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("waiting cost", () => {
  it("backs off sampling while nothing changes", async () => {
    let samples = 0;
    await expect(
      acquireLease(
        { ...request(), minimum: { cores: 4 }, waitLimitMs: 1_500 },
        {
          dbPath: makeDbPath(),
          resources: () => {
            samples += 1;
            return { totalCores: 8, totalMemoryMb: 1_024, freeCores: 0 };
          },
        },
      ),
    ).rejects.toBeInstanceOf(LeaseWaitTimeoutError);
    // Sampling on every 25 ms poll would take some sixty samples.
    expect(samples).toBeLessThan(15);
  });
});

describe("lease run command lifetime", () => {
  function probes(
    alive: readonly number[],
    starts: Readonly<Record<number, string>>,
  ): LeaseOsProbes {
    return {
      isProcessAlive: (pid) => alive.includes(pid),
      processStartTime: (pid) => starts[pid],
      bootId: () => "boot-1",
      pidNamespace: () => "pid:[host]",
    };
  }

  async function leaseWithCommand(dbPath: string) {
    const lease = await acquireLease(request(), {
      dbPath,
      os: probes([100, 200], { 100: "s-100", 200: "s-200" }),
      pid: 100,
      heartbeatTtlMs: false,
    });
    lease.bindCommand(200);
    return lease;
  }

  it("holds the slot while the bound command lives after the owner dies", async () => {
    const dbPath = makeDbPath();
    await using lease = await leaseWithCommand(dbPath);
    const ownerDead = probes([200, 300], { 200: "s-200", 300: "s-300" });
    const status = readLeaseStoreStatus({ dbPath, os: ownerDead });
    expect(status.holds.map((h) => h.id)).toEqual([lease.id]);
    expect(status.holds[0]?.ownerPid).toBe(200);
    await expect(
      acquireLease(
        { ...request(), waitLimitMs: 0 },
        {
          dbPath,
          os: ownerDead,
          pid: 300,
          heartbeatTtlMs: false,
        },
      ),
    ).rejects.toBeInstanceOf(LeaseWaitTimeoutError);

    const commandDead = probes([300], { 300: "s-300" });
    await using next = await acquireLease(
      { ...request(), waitLimitMs: 5_000 },
      {
        dbPath,
        os: commandDead,
        pid: 300,
        heartbeatTtlMs: false,
        pollMs: 10,
      },
    );
    expect(next.id).not.toBe(lease.id);
    expect(
      readLeaseStoreStatus({ dbPath, os: commandDead }).holds.map((h) => h.id),
    ).toEqual([next.id]);
  });

  it("frees the slot when the command pid is reused", async () => {
    const dbPath = makeDbPath();
    await using lease = await leaseWithCommand(dbPath);
    const reused = probes([200, 300], { 200: "s-reused", 300: "s-300" });
    await using next = await acquireLease(
      { ...request(), waitLimitMs: 5_000 },
      {
        dbPath,
        os: reused,
        pid: 300,
        heartbeatTtlMs: false,
        pollMs: 10,
      },
    );
    expect(next.id).not.toBe(lease.id);
    expect(
      readLeaseStoreStatus({ dbPath, os: reused }).holds.map((h) => h.id),
    ).toEqual([next.id]);
  });

  it("does not extend the lease for a child bound only for ancestry", async () => {
    const dbPath = makeDbPath();
    await using lease = await acquireLease(request(), {
      dbPath,
      os: probes([100, 200], { 100: "s-100", 200: "s-200" }),
      pid: 100,
      heartbeatTtlMs: false,
    });
    lease.bindChild(200);
    const ownerDead = probes([200, 300], { 200: "s-200", 300: "s-300" });
    await using next = await acquireLease(
      { ...request(), waitLimitMs: 5_000 },
      {
        dbPath,
        os: ownerDead,
        pid: 300,
        heartbeatTtlMs: false,
        pollMs: 10,
      },
    );
    expect(next.id).not.toBe(lease.id);
  });
});

describe("script leases of a vanished PID sandbox", () => {
  const INITIAL = "pid:[4026531836]";
  const prunerIn = (ownNs: string, init: string) =>
    linuxOs(
      primitives({
        listDir: () => ["1"],
        readLink: (file) => {
          if (file.endsWith("/ns/pid")) return ownNs;
          throw errno("ENOENT");
        },
        readText: (file) => {
          if (file === "/proc/1/comm") return `${init}\n`;
          throw errno("ENOENT");
        },
      }),
    );
  const probe = (
    ownNs: string,
    init: string,
    pidNs = "pid:[9]",
    unrenewed = true,
  ) =>
    prunerIn(ownNs, init).isProcessAliveInNamespace?.(
      pidNs,
      5,
      undefined,
      unrenewed,
    );

  it("calls a vanished namespace dead only where the sandbox was visible", () => {
    expect(probe(INITIAL, "systemd")).toBe(false);
    expect(probe("pid:[2]", "init")).toBe(false);
    // A sibling sandbox sees nothing and keeps the row.
    expect(probe("pid:[2]", "bwrap")).toBeUndefined();
    // Nothing below the initial namespace sees into it.
    expect(probe("pid:[2]", "systemd", INITIAL)).toBeUndefined();
    // A renewed row is freed by its heartbeat instead.
    expect(probe(INITIAL, "systemd", "pid:[9]", false)).toBeUndefined();
  });

  const bwrap = Bun.which("bwrap");
  const sandbox = ["--dev-bind", "/", "/", "--unshare-pid", "--proc", "/proc"];
  const canSandbox =
    process.platform === "linux" &&
    bwrap !== null &&
    Bun.spawnSync([bwrap, ...sandbox, "true"]).exitCode === 0;

  it.skipIf(!canSandbox)(
    "frees the permit of a script that died with its sandbox",
    async () => {
      const dbPath = makeDbPath();
      const factory = path.resolve(import.meta.dir, "../../bin/factory.ts");
      const script = `${JSON.stringify(process.execPath)} ${JSON.stringify(factory)} lease acquire --semaphore life=1; true`;
      const run = Bun.spawn([bwrap!, ...sandbox, "sh", "-c", script], {
        env: { ...process.env, FACTORY_LEASE_DB: dbPath },
        stdout: "ignore",
        stderr: "inherit",
      });
      expect(await run.exited).toBe(0);
      await using lease = await acquireLease(
        {
          semaphores: [{ name: "life", max: 1, declaredIn: "repo.yaml" }],
          priority: 0,
          waitLimitMs: 30_000,
        },
        { dbPath, env: {} },
      );
      expect(readLeaseStoreStatus({ dbPath }).holds.map((h) => h.id)).toEqual([
        lease.id,
      ]);
    },
  );
});
