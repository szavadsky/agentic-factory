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
import { hostOs } from "../../src/core/os/index.js";
import { removeAtFileEnd } from "./tmp-cleanup.js";
import {
  acquireTestSlot,
  TEST_SLOT_HELD_ENV,
  TEST_SLOT_RUNNER_ENV,
  testSlotCount,
  testSlotDir,
  TestSlotTimeoutError,
  testSlotWaitMs,
} from "../../src/core/test-slots.js";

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

const workerId = process.env.BUN_TEST_WORKER_ID;
delete process.env.BUN_TEST_WORKER_ID;

const runnerHeld = Boolean(process.env[TEST_SLOT_RUNNER_ENV]);
delete process.env[TEST_SLOT_RUNNER_ENV];

// A test process marks `FACTORY_TEST_SLOT_HELD` only when a slot is actually
// held — by the enclosing test, by `scripts/run-tests.ts` (`runnerHeld`), or
// acquired here for a raw `bun test` invocation.
if (!process.env[TEST_SLOT_HELD_ENV]) {
  if (!runnerHeld) {
    const slots = testSlotCount(process.env);
    // Parallel workers share one slot keyed by the top `bun test` PID (`ppid`).
    const invocationPid =
      workerId && process.ppid > 1 ? process.ppid : process.pid;
    try {
      await acquireTestSlot({
        dir: testSlotDir(process.env),
        slots,
        hostOs: hostOs(),
        pid: invocationPid,
        shareClaim: true,
        timeoutMs: testSlotWaitMs(process.env),
        onWait: () =>
          console.error(
            `bun test: waiting for one of ${slots} host test slots`,
          ),
      });
    } catch (error) {
      if (error instanceof TestSlotTimeoutError) {
        const detail =
          error.holders.length > 0 ? error.holders.join(", ") : error.message;
        console.error(`bun test: test slot wait exceeded: ${detail}`);
        process.exit(126);
      }
      throw error;
    }
  }
  process.env[TEST_SLOT_HELD_ENV] = "1";
}
