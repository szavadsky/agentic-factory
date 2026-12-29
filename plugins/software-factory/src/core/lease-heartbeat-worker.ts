/** Worker-thread lease heartbeat: renews a held row even while the holder's event loop is blocked. */

import { renewLeaseHeartbeat } from "./lease-heartbeat.js";
import type { HeartbeatReport, HeartbeatStart } from "./lease-store-types.js";

interface WorkerScope {
  onmessage: ((event: { data?: unknown }) => void) | null;
  postMessage: (message: HeartbeatReport | { type: "ready" }) => void;
}

const scope = globalThis as unknown as WorkerScope;

scope.onmessage = (event: { data?: unknown }) => {
  const start = event.data as HeartbeatStart;
  const timer = setInterval(() => {
    const report = renewLeaseHeartbeat(start);
    if (report === undefined) return;
    scope.postMessage(report);
    if (report.type === "lost") clearInterval(timer);
  }, start.intervalMs);
  scope.postMessage({ type: "ready" });
};
