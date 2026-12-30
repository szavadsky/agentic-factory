import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import type { SandboxCommand } from "../../src/core/os/index.js";
import { runProcess } from "../../src/core/proc.js";
import { runInSandbox } from "../../src/core/sandbox.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { acquireAgentSlot } from "../../src/kernel/turn-slots.js";
import { BWRAP } from "../harness/sandbox-helpers.js";
import { withLeaseDb } from "../helpers/lease-process.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { implementerVars } from "./tier-fallback-helpers.js";

const STORE_MODULE = path.resolve(
  import.meta.dir,
  "../../src/core/lease-store.ts",
);

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    removeTreeSync(tempDirs.pop()!);
  }
});

/**
 * A run wrapper that hides the PID namespace. With `clearEnv` it also drops the
 * environment, so only the lease file it mounts can identify the turn's lease.
 */
function writeLeaseWrapper(dir: string, clearEnv: boolean): SandboxCommand {
  const file = path.join(dir, "lease-wrapper");
  const clearing = clearEnv
    ? `--clearenv --setenv FACTORY_LEASE_DB "$FACTORY_LEASE_DB" \\
  \${FACTORY_LEASE_FILE:+--ro-bind-try "$FACTORY_LEASE_FILE" /dev/.factory-lease.json}`
    : "";
  fs.writeFileSync(
    file,
    `#!/bin/sh
exec ${JSON.stringify(BWRAP)} --ro-bind / / --dev /dev --proc /proc --unshare-all --die-with-parent \\
  --bind ${JSON.stringify(dir)} ${JSON.stringify(dir)} ${clearing} "$@"
`,
    { mode: 0o755 },
  );
  return { binary: file, args: [] };
}

/** Takes the semaphore the enclosing turn holds and reports how it got it. */
function writeNestedLeaseScript(dir: string): string {
  const file = path.join(dir, "nested.ts");
  fs.writeFileSync(
    file,
    `
import fs from "node:fs";
import { acquireLease } from ${JSON.stringify(STORE_MODULE)};
const lease = await acquireLease(
  {
    semaphores: [{ name: "overall", max: 1, declaredIn: "run.yaml" }],
    priority: 0,
    waitLimitMs: 2000,
  },
  { pollMs: 10 },
);
console.log(JSON.stringify({
  nested: lease.nested,
  covered: lease.coveredSemaphores.map((sem) => sem.name),
  hasTokenEnv: Boolean(process.env.FACTORY_LEASE_TOKEN),
  hasFileEnv: Boolean(process.env.FACTORY_LEASE_FILE),
  pidNs: fs.readlinkSync("/proc/self/ns/pid"),
}));
await lease.release();
`,
  );
  return file;
}

describe("kernel turn leases inside a run sandbox", () => {
  it.skipIf(!BWRAP).each([
    { wrapper: "clears the environment", clearEnv: true },
    { wrapper: "keeps the environment", clearEnv: false },
  ])(
    "covers a turn's nested lease inside a run wrapper that hides the PID namespace and $wrapper",
    async ({ clearEnv }) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turn-lease-sandbox-"));
      tempDirs.push(dir);
      const { repo, goal } = setupFlowRepo({
        semaphores: [{ name: "overall", max: 1 }],
        limits: { overallSemaphore: "overall" },
        gates: [],
        git: false as const,
      });
      const script = writeNestedLeaseScript(dir);
      const sandbox = writeLeaseWrapper(dir, clearEnv);
      const sandboxed = (cmd: string[]) =>
        runInSandbox(sandbox, () =>
          runProcess({ cmd, cwd: repo.dir, timeoutSec: 30 }),
        );
      const harness = new FakeHarness({ id: "fake" });
      let nested: Awaited<ReturnType<typeof runProcess>> | undefined;
      harness.script(async (req, ctx) => {
        nested = await sandboxed([process.execPath, script]);
        ctx.writeOutcome(outcome({ summary: "done" }));
        return fakeTurnResult(req);
      });
      try {
        const runtime = await makeRuntime(
          repo,
          goal,
          { fake: harness },
          { prepareIntegrationCheckout: false },
        );
        await withLeaseDb(path.join(dir, "leases.sqlite"), async () => {
          // Probes, git and setup run through the wrapper holding no lease.
          expect((await sandboxed(["true"])).code).toBe(0);
          const slot = await acquireAgentSlot(
            runtime,
            resolveTurn(runtime, "implementer", "implementer"),
            [],
          );
          if (slot === undefined) throw new Error("agent slot not granted");
          try {
            await runAgentTurn(runtime, {
              target: slot.target,
              cwd: repo.dir,
              meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
              vars: implementerVars,
              expectation: "any",
              tierSlots: slot,
            });
          } finally {
            slot.release();
          }
        });
        if (nested === undefined) throw new Error("turn never ran");
        expect(nested.stderr).toBe("");
        expect(nested.code).toBe(0);
        const parsed = JSON.parse(nested.stdout.trim()) as { pidNs: string };
        expect(parsed).toMatchObject({
          nested: true,
          covered: ["overall"],
          hasTokenEnv: !clearEnv,
          hasFileEnv: !clearEnv,
        });
        expect(parsed.pidNs).not.toBe(fs.readlinkSync("/proc/self/ns/pid"));
      } finally {
        cleanupFlowRepo(repo);
      }
    },
  );
});
