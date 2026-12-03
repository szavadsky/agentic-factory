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

process.env.TMPDIR = fs.realpathSync(os.tmpdir());

// A test process runs under a full run's slot (or a focused run that needs
// none), so a runner it spawns is nested and skips host admission instead of
// queueing behind its own parent. The runner strips this from the env it gives
// tests, so the preload sets it again in each worker.
process.env.FACTORY_TEST_SLOT_HELD = "1";
