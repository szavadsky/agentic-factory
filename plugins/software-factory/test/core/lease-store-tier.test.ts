import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  acquireLease,
  LeaseTierOrderError,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import type {
  LeaseRequest,
  LeaseSemaphoreRequest,
} from "../../src/core/lease-store-types.js";
import { waitFor } from "../helpers/lease-process.js";

const STORE_MODULE = path.resolve(
  import.meta.dir,
  "../../src/core/lease-store.ts",
);

const tempDirs: string[] = [];

function makeDbPath(prefix = "lease-tier-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return path.join(dir, "leases.sqlite");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    removeTreeSync(tempDirs.pop()!);
  }
});

function sem(
  name: string,
  tier: number,
  extra: Partial<LeaseSemaphoreRequest> = {},
): LeaseSemaphoreRequest {
  return { name, max: 1, declaredIn: "test.yaml", tier, ...extra };
}

function request(
  semaphores: LeaseSemaphoreRequest[],
  waitLimitMs = 5_000,
): LeaseRequest {
  return { semaphores, priority: 0, waitLimitMs };
}

function heldNames(dbPath: string): string[] {
  return readLeaseStoreStatus({ dbPath }).holds.flatMap((hold) =>
    hold.semaphores.map((entry) => entry.name),
  );
}

async function childOutcome(
  dbPath: string,
  outer: { env(): Record<string, string> },
  semaphore: LeaseSemaphoreRequest,
): Promise<{ ok: boolean; nested?: boolean; error?: string }> {
  const script = `
import { acquireLease } from ${JSON.stringify(STORE_MODULE)};
try {
  const lease = await acquireLease(
    {
      semaphores: [${JSON.stringify(semaphore)}],
      priority: 0,
      waitLimitMs: 60000,
    },
    { dbPath: ${JSON.stringify(dbPath)}, pollMs: 10 },
  );
  console.log("RESULT:" + JSON.stringify({ ok: true, nested: lease.nested }));
  await lease.release();
} catch (error) {
  console.log("RESULT:" + JSON.stringify({ ok: false, error: error.name }));
}
`;
  const child = Bun.spawn([process.execPath, "-e", script], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...outer.env() },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`child exited ${code}: ${stderr}`);
  const line = stdout
    .split("\n")
    .find((candidate) => candidate.startsWith("RESULT:"));
  if (line === undefined) throw new Error(`no result in: ${stdout}`);
  return JSON.parse(line.slice("RESULT:".length)) as {
    ok: boolean;
    nested?: boolean;
    error?: string;
  };
}

describe("lease tier ordering", () => {
  it("refuses out-of-order nested requests before queueing and allows in-order and covered ones", async () => {
    const dbPath = makeDbPath();
    const outer = await acquireLease(request([sem("A", 0)]), {
      dbPath,
      pollMs: 10,
    });
    try {
      await expect(
        acquireLease(request([sem("A", 0), sem("B", 0)], 60_000), {
          dbPath,
          pollMs: 10,
          outerTokens: [outer.token],
        }),
      ).rejects.toBeInstanceOf(LeaseTierOrderError);
      expect(readLeaseStoreStatus({ dbPath }).waiting).toEqual([]);

      const same = await acquireLease(request([sem("A", 0)]), {
        dbPath,
        pollMs: 10,
        outerTokens: [outer.token],
      });
      expect(same.nested).toBe(true);
      expect(same.semaphores).toEqual([]);
      await same.release();

      const inOrder = await acquireLease(request([sem("A", 0), sem("B", 5)]), {
        dbPath,
        pollMs: 10,
        outerTokens: [outer.token],
      });
      expect(inOrder.nested).toBe(true);
      expect(inOrder.coveredSemaphores.map((entry) => entry.name)).toEqual([
        "A",
      ]);
      expect(inOrder.semaphores.map((entry) => entry.name)).toEqual(["B"]);
      await inOrder.release();

      const spanning = await acquireLease(
        request([sem("A", 0), sem("B", 5), sem("C", 10)]),
        { dbPath, pollMs: 10, outerTokens: [outer.token] },
      );
      expect(spanning.semaphores.map((entry) => entry.name)).toEqual([
        "B",
        "C",
      ]);
      await spanning.release();
    } finally {
      await outer.release();
    }

    const lower = await acquireLease(request([sem("A", 5)]), {
      dbPath,
      pollMs: 10,
    });
    try {
      await expect(
        acquireLease(request([sem("B", 0)], 60_000), {
          dbPath,
          pollMs: 10,
          outerTokens: [lower.token],
        }),
      ).rejects.toBeInstanceOf(LeaseTierOrderError);
      expect(readLeaseStoreStatus({ dbPath }).waiting).toEqual([]);
    } finally {
      await lower.release();
    }

    const spanningOuter = await acquireLease(
      request([sem("A", 0), sem("B", 5)]),
      { dbPath, pollMs: 10 },
    );
    try {
      await expect(
        acquireLease(request([sem("B", 5), sem("C", 5)], 60_000), {
          dbPath,
          pollMs: 10,
          outerTokens: [spanningOuter.token],
        }),
      ).rejects.toBeInstanceOf(LeaseTierOrderError);
      const covered = await acquireLease(request([sem("A", 0), sem("B", 5)]), {
        dbPath,
        pollMs: 10,
        outerTokens: [spanningOuter.token],
      });
      expect(covered.nested).toBe(true);
      expect(covered.semaphores).toEqual([]);
      await covered.release();
      const deeper = await acquireLease(request([sem("B", 5), sem("C", 10)]), {
        dbPath,
        pollMs: 10,
        outerTokens: [spanningOuter.token],
      });
      expect(deeper.semaphores.map((entry) => entry.name)).toEqual(["C"]);
      await deeper.release();
    } finally {
      await spanningOuter.release();
    }
  });

  it("handles internal tiers 10 and 15 in order and rejects same-tier additions", async () => {
    const dbPath = makeDbPath();
    const outer = await acquireLease(request([sem("A", 10)]), {
      dbPath,
      pollMs: 10,
    });
    try {
      await expect(
        acquireLease(request([sem("A", 10), sem("B", 10)], 60_000), {
          dbPath,
          pollMs: 10,
          outerTokens: [outer.token],
        }),
      ).rejects.toBeInstanceOf(LeaseTierOrderError);
      await expect(
        acquireLease(request([sem("B", 5)], 60_000), {
          dbPath,
          pollMs: 10,
          outerTokens: [outer.token],
        }),
      ).rejects.toBeInstanceOf(LeaseTierOrderError);
      const deeper = await acquireLease(request([sem("B", 15)]), {
        dbPath,
        pollMs: 10,
        outerTokens: [outer.token],
      });
      expect(deeper.nested).toBe(false);
      expect(deeper.semaphores.map((entry) => entry.name)).toEqual(["B"]);
      expect(readLeaseStoreStatus({ dbPath }).waiting).toEqual([]);
      await deeper.release();
    } finally {
      await outer.release();
    }

    const deepest = await acquireLease(request([sem("A", 15)]), {
      dbPath,
      pollMs: 10,
    });
    try {
      await expect(
        acquireLease(request([sem("B", 10)], 60_000), {
          dbPath,
          pollMs: 10,
          outerTokens: [deepest.token],
        }),
      ).rejects.toBeInstanceOf(LeaseTierOrderError);
      expect(readLeaseStoreStatus({ dbPath }).waiting).toEqual([]);
    } finally {
      await deepest.release();
    }
  });

  it("refuses out-of-order nested requests through a child process and lets in-order ones proceed", async () => {
    const dbPath = makeDbPath();
    const outer = await acquireLease(request([sem("A", 0)]), {
      dbPath,
      pollMs: 10,
    });
    try {
      const refused = await childOutcome(dbPath, outer, sem("B", 0));
      expect(refused).toEqual({ ok: false, error: "LeaseTierOrderError" });
      expect(readLeaseStoreStatus({ dbPath }).waiting).toEqual([]);
      expect(heldNames(dbPath)).toEqual(["A"]);

      const accepted = await childOutcome(dbPath, outer, sem("B", 5));
      expect(accepted).toEqual({ ok: true, nested: false });
      expect(heldNames(dbPath)).toEqual(["A"]);
    } finally {
      await outer.release();
    }

    const gate = await acquireLease(request([sem("A", 5)]), {
      dbPath,
      pollMs: 10,
    });
    try {
      const refused = await childOutcome(dbPath, gate, sem("B", 0));
      expect(refused).toEqual({ ok: false, error: "LeaseTierOrderError" });
      expect(readLeaseStoreStatus({ dbPath }).waiting).toEqual([]);
    } finally {
      await gate.release();
    }
  });

  it("rejects a non-integer or negative tier", async () => {
    const dbPath = makeDbPath();
    await expect(
      acquireLease(request([sem("A", -1)]), { dbPath }),
    ).rejects.toThrow(/tier/);
    await expect(
      acquireLease(request([sem("A", 1.5)]), { dbPath }),
    ).rejects.toThrow(/tier/);
  });
});

describe("spanning lease reservations", () => {
  it("keeps a spanning request all or nothing while its child-visible tier stays unreserved", async () => {
    const dbPath = makeDbPath();
    const holder = await acquireLease(request([sem("A", 0)]), {
      dbPath,
      pollMs: 10,
    });
    let settled = false;
    const spanning = acquireLease(request([sem("A", 0), sem("B", 5)], 10_000), {
      dbPath,
      pollMs: 10,
      skipLimit: 0,
    }).then((lease) => {
      settled = true;
      return lease;
    });
    try {
      const waiting = await waitFor(
        () =>
          readLeaseStoreStatus({ dbPath }).waiting.length === 1
            ? readLeaseStoreStatus({ dbPath }).waiting[0]
            : undefined,
        "spanning request queued",
      );
      expect(waiting.semaphores.map((entry) => entry.name)).toEqual(["A", "B"]);
      expect(settled).toBe(false);
      expect(heldNames(dbPath)).toEqual(["A"]);
      expect(
        waiting.waitingFor?.map((reason) =>
          reason.kind === "semaphore" ? reason.name : reason.kind,
        ),
      ).toEqual(["A"]);

      const child = await acquireLease(
        request([sem("A", 0), sem("B", 5)], 500),
        { dbPath, pollMs: 10, outerTokens: [holder.token] },
      );
      expect(child.nested).toBe(true);
      expect(child.coveredSemaphores.map((entry) => entry.name)).toEqual(["A"]);
      expect(child.semaphores.map((entry) => entry.name)).toEqual(["B"]);
      expect(settled).toBe(false);
      expect(heldNames(dbPath).sort()).toEqual(["A", "B"]);
      await child.release();

      await holder.release();
      const granted = await spanning;
      expect(granted.semaphores.map((entry) => entry.name)).toEqual(["A", "B"]);
      expect(heldNames(dbPath).sort()).toEqual(["A", "B"]);
      await granted.release();
      expect(heldNames(dbPath)).toEqual([]);
    } finally {
      await holder.release();
    }
  });
});

describe("all-slots spanning reservations", () => {
  it("reserves only the highest tier so a holder's child reaches the free lower-tier semaphore", async () => {
    const dbPath = makeDbPath();
    const holder = await acquireLease(request([sem("A", 0)]), {
      dbPath,
      pollMs: 10,
    });
    let settled = false;
    const spanning = acquireLease(
      request(
        [sem("A", 0, { allSlots: true }), sem("B", 5, { allSlots: true })],
        10_000,
      ),
      { dbPath, pollMs: 10 },
    ).then((lease) => {
      settled = true;
      return lease;
    });
    try {
      const waiting = await waitFor(() => {
        const status = readLeaseStoreStatus({ dbPath });
        return status.waiting.length === 1 ? status.waiting[0] : undefined;
      }, "all-slots spanning request queued");
      expect(waiting.semaphores.map((entry) => entry.name)).toEqual(["A", "B"]);
      expect(waiting.semaphores.every((entry) => entry.allSlots)).toBe(true);
      expect(settled).toBe(false);

      const child = await acquireLease(
        request([sem("A", 0), sem("B", 5)], 500),
        { dbPath, pollMs: 10, outerTokens: [holder.token] },
      );
      expect(child.nested).toBe(true);
      expect(child.semaphores.map((entry) => entry.name)).toEqual(["B"]);
      expect(settled).toBe(false);
      await child.release();

      await holder.release();
      const granted = await spanning;
      expect(granted.semaphores.map((entry) => entry.name)).toEqual(["A", "B"]);
      await granted.release();
    } finally {
      await holder.release();
    }
  });
});
