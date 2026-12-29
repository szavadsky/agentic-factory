/** Heartbeat of a held lease row: renewed on a worker thread, or on the owning thread when no worker can run. */

import { Database } from "bun:sqlite";
import fs from "node:fs";
import { retryOnBusy } from "./lease-store-db.js";
import { LeaseLostError } from "./lease-store-errors.js";
import type { HeartbeatReport, HeartbeatStart } from "./lease-store-types.js";
import { logger } from "./logger.js";
import { errorMessage } from "./text.js";

/** Default cross-namespace heartbeat expiry window (ms). */
export const DEFAULT_HEARTBEAT_TTL_MS = 30_000;

/** Validates and resolves the heartbeat TTL (`undefined` disables heartbeat). */
export function resolveHeartbeatTtlMs(
  option: number | false | undefined,
): number | undefined {
  if (option === false) return undefined;
  const ttlMs = option ?? DEFAULT_HEARTBEAT_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error(
      `lease heartbeatTtlMs must be a positive finite number or false, got ${ttlMs}`,
    );
  }
  return ttlMs;
}

/** Renewal cadence for a given heartbeat TTL (ms). */
export function heartbeatIntervalMs(ttlMs: number): number {
  return Math.max(10, Math.min(10_000, Math.floor(ttlMs / 3)));
}

/** Updates a lease row's heartbeat and expiry timestamps; returns whether the row still exists. */
export function updateLeaseHeartbeat(
  db: Database,
  leaseId: number,
  token: string,
  heartbeatAt: number,
  expiresAt: number,
): boolean {
  const result = db
    .query(
      `UPDATE leases
          SET heartbeat_at = ?, expires_at = ?
        WHERE id = ? AND token = ?`,
    )
    .run(heartbeatAt, expiresAt, leaseId, token);
  return result.changes > 0;
}

function isMissingDbError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  return (
    code === "ENOENT" ||
    code === "SQLITE_CANTOPEN" ||
    /unable to open database file/i.test(err.message)
  );
}

/** Renews the row once; a report says it is gone or could not be written. */
export function renewLeaseHeartbeat(
  start: HeartbeatStart,
): HeartbeatReport | undefined {
  if (!fs.existsSync(start.dbPath)) {
    return { type: "lost", detail: "lease store file is gone" };
  }
  let db: Database;
  try {
    db = new Database(start.dbPath, { create: false });
  } catch (err) {
    if (isMissingDbError(err)) {
      return { type: "lost", detail: "lease store file is gone" };
    }
    return { type: "error", detail: errorMessage(err) };
  }
  try {
    const now = start.clockBase + Math.max(0, Date.now() - start.epochBase);
    const alive = retryOnBusy(() => {
      db.exec("PRAGMA busy_timeout = 5000;");
      return updateLeaseHeartbeat(
        db,
        start.id,
        start.token,
        now,
        now + start.ttlMs,
      );
    });
    return alive
      ? undefined
      : { type: "lost", detail: "lease row vanished from the store" };
  } catch (err) {
    return { type: "error", detail: errorMessage(err) };
  } finally {
    db.close();
  }
}

/** Bun's worker can leave the event loop; the DOM's `Worker` type lacks these. */
type BunWorker = Worker & { ref(): void; unref(): void };

/**
 * Starts renewing a held row and resolves to the stop function once renewal is
 * running, so no lease is handed out that nothing renews.
 */
export function startLeaseHeartbeat(input: {
  dbPath: string;
  id: number;
  token: string;
  now: () => number;
  ttlMs: number;
  onLeaseLost?: ((error: LeaseLostError) => void) | undefined;
}): Promise<() => Promise<void>> {
  const start: HeartbeatStart = {
    dbPath: input.dbPath,
    id: input.id,
    token: input.token,
    ttlMs: input.ttlMs,
    intervalMs: heartbeatIntervalMs(input.ttlMs),
    clockBase: input.now(),
    epochBase: Date.now(),
  };
  let stopped = false;
  let stopping: Promise<void> | undefined;
  let halt = (): Promise<void> => Promise.resolve();
  const stop = (): Promise<void> => {
    stopped = true;
    stopping ??= halt();
    return stopping;
  };
  const receive = (report: HeartbeatReport): void => {
    if (stopped) return;
    if (report.type === "error") {
      logger.warn(
        `[lease] heartbeat failed for lease ${input.id}: ${report.detail}`,
      );
      return;
    }
    void stop();
    const error = new LeaseLostError(input.id, report.detail);
    // Without a handler the holder keeps running: losing a lease is not its failure.
    if (input.onLeaseLost !== undefined) input.onLeaseLost(error);
    else logger.warn(`[lease] ${error.message}`);
  };
  return new Promise((resolve) => {
    let fellBack = false;
    const renewOnThisThread = (reason: string): void => {
      if (stopped || fellBack) return;
      fellBack = true;
      logger.warn(
        `[lease] heartbeat worker unavailable for lease ${input.id}, renewing on the owning thread: ${reason}`,
      );
      const timer = setInterval(() => {
        const report = renewLeaseHeartbeat(start);
        if (report !== undefined) receive(report);
      }, start.intervalMs);
      timer.unref();
      halt = () => {
        clearInterval(timer);
        return Promise.resolve();
      };
      resolve(stop);
    };
    try {
      const worker = new Worker(
        new URL("./lease-heartbeat-worker.ts", import.meta.url),
      ) as BunWorker;
      // Bun's Worker.terminate() returns nothing; only `close` says the thread
      // and its database handle are gone.
      const closed = new Promise<void>((done) => {
        worker.addEventListener("close", () => {
          done();
          renewOnThisThread("worker exited");
        });
      });
      halt = () => {
        worker.ref();
        worker.terminate();
        return closed;
      };
      worker.onmessage = (event: { data?: unknown }) => {
        const report = event.data as HeartbeatReport | { type: "ready" };
        if (report.type !== "ready") {
          receive(report);
          return;
        }
        worker.unref();
        resolve(stop);
      };
      worker.onerror = (event: { message?: string }) => {
        worker.terminate();
        renewOnThisThread(event.message ?? "unknown error");
      };
      worker.postMessage(start);
    } catch (err) {
      renewOnThisThread(errorMessage(err));
    }
  });
}
