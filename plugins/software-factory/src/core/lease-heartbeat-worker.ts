/** Worker-thread lease heartbeat: renews a held row even while the holder's event loop is blocked. */

import { Database } from "bun:sqlite";
import fs from "node:fs";
import { retryOnBusy } from "./lease-store-db.js";
import { updateLeaseHeartbeat } from "./lease-store-handle.js";

interface StartMessage {
  dbPath: string;
  id: number;
  token: string;
  ttlMs: number;
  intervalMs: number;
  clockBase: number;
  epochBase: number;
}

type HeartbeatReport =
  { type: "lost"; detail: string } | { type: "error"; detail: string };

interface WorkerScope {
  onmessage: ((event: { data?: unknown }) => void) | null;
  postMessage: (message: HeartbeatReport) => void;
}

const scope = globalThis as unknown as WorkerScope;

function isMissingDbError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  return (
    code === "ENOENT" ||
    code === "SQLITE_CANTOPEN" ||
    /unable to open database file/i.test(err.message)
  );
}

function parseStart(data: unknown): StartMessage | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const message = data as Record<string, unknown>;
  if (
    typeof message.dbPath !== "string" ||
    typeof message.id !== "number" ||
    typeof message.token !== "string" ||
    typeof message.ttlMs !== "number" ||
    typeof message.intervalMs !== "number" ||
    typeof message.clockBase !== "number" ||
    typeof message.epochBase !== "number"
  ) {
    return undefined;
  }
  return {
    dbPath: message.dbPath,
    id: message.id,
    token: message.token,
    ttlMs: message.ttlMs,
    intervalMs: message.intervalMs,
    clockBase: message.clockBase,
    epochBase: message.epochBase,
  };
}

function heartbeatNow(start: StartMessage): number {
  return start.clockBase + Math.max(0, Date.now() - start.epochBase);
}

function touch(start: StartMessage): HeartbeatReport | undefined {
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
    return {
      type: "error",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  try {
    const now = heartbeatNow(start);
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
    return {
      type: "error",
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    db.close();
  }
}

scope.onmessage = (event: { data?: unknown }) => {
  const start = parseStart(event.data);
  if (start === undefined) return;
  let timer: ReturnType<typeof setInterval> | undefined;
  const tick = (): void => {
    const report = touch(start);
    if (report === undefined) return;
    scope.postMessage(report);
    if (report.type === "lost" && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  timer = setInterval(tick, start.intervalMs);
};
