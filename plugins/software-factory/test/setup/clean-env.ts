// The factory runs gates with its own FACTORY_RUN_CONFIG (real harness
// aliases) in the environment. config.ts reads it for every launch, so an
// inherited value made fake-harness launches stop as infra. Tests carry their
// own run.yaml or pass --run-config.
delete process.env.FACTORY_RUN_CONFIG;

// Tests name tmp paths lexically and compare them with paths git, the kernel
// and spawned binaries print: git registers worktrees by real path, and a
// pinned binary runs from its real path. macOS tmp is /var -> /private/var, so
// a lexical tmp path never equals what they print. Resolve the tmp root once,
// so every test path is already real.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireLease,
  defaultLeaseStorePath,
  LeaseWaitTimeoutError,
} from "../../src/core/lease-store.js";
import { resolveGateLeaseRequest } from "../../scripts/gate-lease-config.js";
import {
  gateLeaseHolders,
  testsGateWaitMs,
} from "../../scripts/gate-lease-env.js";
import { removeAtFileEnd } from "./tmp-cleanup.js";

// The admission lease belongs to the top `bun test` invocation and lives in
// the host store named before the preload points HOME and FACTORY_LEASE_DB at
// its own temp home.
const hostLeaseDb = defaultLeaseStorePath();

process.env.TMPDIR = fs.realpathSync(os.tmpdir());

// Keep launch-time ~/.acpx cleanup away from the operator's real store.
const testHome = fs.mkdtempSync(
  path.join(process.env.TMPDIR, "factory-test-home-"),
);
// On win32, SHGetKnownFolderPath (turbo's config dir, etc.) fails when
// USERPROFILE points at a temp home without AppData subdirs; create them.
if (process.platform === "win32") {
  fs.mkdirSync(path.join(testHome, "AppData", "Roaming"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(testHome, "AppData", "Local"), { recursive: true });
}
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
// Keep default lease store reads and writes inside the test's temp home,
// overriding any host FACTORY_LEASE_DB, XDG_STATE_HOME, or ~/.local/state store.
process.env.FACTORY_LEASE_DB = path.join(
  testHome,
  ".local",
  "state",
  "factory",
  "leases.sqlite",
);
removeAtFileEnd(() => {
  fs.rmSync(testHome, { recursive: true, force: true });
});

// Parallel workers of one invocation share the top `bun test` pid as owner,
// join its waiting/held row while contending, and never release it on worker
// exit: the lease lives while the invocation pid lives.
const workerId = process.env.BUN_TEST_WORKER_ID;
delete process.env.BUN_TEST_WORKER_ID;
const invocationPid = workerId && process.ppid > 1 ? process.ppid : process.pid;

// A raw `bun test` run takes the repo's test gate semaphores with a small
// memory-only minimum (a focused run needs roughly 260 MiB). A nested run
// covered by an outer lease acquires nothing extra; no declared test gate
// means no lease.
const gateRequest = resolveGateLeaseRequest({
  gateId: "tests",
  env: process.env,
});
if (
  gateRequest !== undefined &&
  (gateRequest.semaphores.length > 0 || gateRequest.minimum !== undefined)
) {
  const names = gateRequest.semaphores.map((sem) => sem.name);
  try {
    await acquireLease(
      {
        semaphores: gateRequest.semaphores,
        minimum: { memoryMb: 384 },
        priority: 0,
        waitLimitMs: testsGateWaitMs(process.env),
      },
      {
        dbPath: hostLeaseDb,
        env: process.env,
        pid: invocationPid,
        inheritable: true,
        joinOwner: true,
        onWait: () => {
          console.error(`bun test: waiting for ${names.join(", ")} lease`);
        },
      },
    );
  } catch (error) {
    if (error instanceof LeaseWaitTimeoutError) {
      const holders = gateLeaseHolders(error.status, names);
      const detail = holders.length > 0 ? holders.join("; ") : error.message;
      console.error(`bun test: lease wait exceeded: ${detail}`);
      process.exit(126);
    }
    throw error;
  }
}
