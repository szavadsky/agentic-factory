/**
 * Releases a raw `bun test` invocation's lease and removes its invocation
 * files once the top invocation process ends. Runs inside the same PID
 * namespace as that process so it can observe its death even when the host
 * cannot inspect the namespace's pids.
 */
import fs from "node:fs";
import { releaseLeaseById } from "../../src/core/lease-store.js";
import { hostOs } from "../../src/core/os/index.js";

interface WatchRequest {
  dbPath: string;
  leaseId: number | null;
  ownerPid: number;
  startTime: string | null;
  cleanup: string[];
}

function isZombie(pid: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const after = stat.slice(stat.lastIndexOf(")") + 1).trim();
    return after.startsWith("Z");
  } catch {
    return true;
  }
}

async function main(): Promise<void> {
  const raw = process.argv[2];
  if (!raw) process.exit(2);
  const request = JSON.parse(raw) as WatchRequest;
  const os = hostOs();
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));
  const ownerAlive = (): boolean => {
    if (request.ownerPid <= 1) return false;
    if (!os.isProcessAlive(request.ownerPid)) return false;
    if (request.startTime !== null) {
      const current = os.processStartTime(request.ownerPid);
      if (current !== undefined && current !== request.startTime) return false;
    }
    return !isZombie(request.ownerPid);
  };

  while (ownerAlive()) await sleep(50);
  if (request.leaseId !== null) {
    try {
      releaseLeaseById(request.leaseId, {
        dbPath: request.dbPath,
        os,
      });
    } catch {
      // Best effort: dead-owner pruning still applies in the same namespace.
    }
  }
  for (const file of request.cleanup) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
  process.exit(0);
}

void main();
