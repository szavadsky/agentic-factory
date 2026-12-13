import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import {
  reapGateProcesses,
  reapSeamStrays,
  trackSeamGroup,
} from "../../src/core/seam-processes.js";
import { emptyUsage, FakeHarness } from "../../src/harness/fake/index.js";
import type {
  Caps,
  Harness,
  TurnRequest,
  TurnResult,
} from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { boundaryTarget } from "../../src/kernel/flow-context.js";
import { seamEnv, waitDead, waitForPid } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";

const DETACH = "perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV'";

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function killGroupBestEffort(pgid: number | undefined): void {
  if (pgid !== undefined && pgid > 1) hostOs().killGroup(pgid, "SIGKILL");
}

const agentVars = {
  turn: "boundary",
  iteration: "1",
  intent_path: "/g/intent.md",
  plan_path: "/g/plan.md",
  checkout: "/wt",
  pack_path: "/g/pack.md",
  digest_path: "",
  steers_index: "none",
};

/** Matches acpx/omp: track group at spawn, kill on abort, reap only after close. */
class TrackedTimeoutHarness implements Harness {
  readonly id = "tracked-timeout";
  async caps(): Promise<Caps> {
    return {
      resume: true,
      resumeAcrossModels: true,
      compact: "local",
      subagents: "none",
      structuredOutput: "none",
      usage: { cache: true, cost: true },
    };
  }
  async turn(req: TurnRequest): Promise<TurnResult> {
    const strayFile = path.join(req.cwd, "tracked-stray.pid");
    // The stray sleeps 120 s so it outlives the post-reap poll and the kernel
    // settle grace; its death before settle can then only come from a kill
    // (POSIX: the seam reap, since setsid puts it in its own group beyond the
    // leader-group kill; Windows: the abort tree kill), never from its own expiry.
    const script = [
      `${DETACH} sleep 120 </dev/null >/dev/null 2>&1 &`,
      `echo $! > ${quote(strayFile)}`,
      "wait",
    ].join("\n");
    const seamId = newSeamId();
    const child = spawn("sh", ["-c", script], {
      cwd: req.cwd,
      detached: true,
      stdio: "ignore",
      env: seamEnv(seamId),
    });
    const release = trackSeamGroup(req.cwd, child.pid!, seamId);
    const exited = new Promise<void>((resolve) => {
      child.on("close", () => resolve());
    });
    const pidReady = (async () => {
      while (!fs.existsSync(strayFile) && child.exitCode === null) {
        await new Promise<void>((r) => setTimeout(r, 10));
      }
    })();
    let killStarted = false;
    const killGated = () => {
      if (killStarted) return;
      killStarted = true;
      void (async () => {
        // The kill waits for the pid file the shell writes, so it cannot
        // land before the handshake it races.
        await pidReady;
        await new Promise<void>((r) => setTimeout(r, 2000));
        killGroupBestEffort(child.pid);
      })();
    };
    req.signal?.addEventListener("abort", killGated, { once: true });
    if (req.signal?.aborted) killGated();
    await exited;
    // release precedes the reap because a live seam's members are exempt from
    // the stray sweep; reaping before release could never touch this stray,
    // leaving only its sleep expiry to end the poll.
    release();
    await reapSeamStrays();
    try {
      const strayPid = Number(fs.readFileSync(strayFile, "utf8").trim());
      const deadline = Date.now() + 10_000;
      while (
        strayPid > 1 &&
        hostOs().isProcessAlive(strayPid) &&
        Date.now() < deadline
      )
        await new Promise<void>((r) => setTimeout(r, 10));
    } catch {
      // shell died before writing stray file
    }
    // A reap is not instantaneous (SIGTERM grace, then SIGKILL); the settle
    // hook must not race ahead of it.
    await new Promise<void>((resolve) => setTimeout(resolve, 500));
    return {
      stop: { kind: "cancelled" } as const,
      text: "",
      usage: emptyUsage(),
      session: req.session,
      model: req.model,
      attempts: [],
    };
  }
}

describe("turn seam reap on wall timeout", () => {
  it("reaps a timed-out tracked harness's stray before settle", async () => {
    const root = makeTmp("turn-seam-timeout-");
    const dir = path.join(root, "wt");
    fs.mkdirSync(dir, { recursive: true });
    const tracked = new TrackedTimeoutHarness();
    const fake = new FakeHarness({ id: "fake" });
    const runtime = runtimeFor(fake, root);
    runtime.limits.timeoutSettleGraceMs = 30_000; // orphan timeline (shell start + gated kill + reap) exceeds the 5 s default grace on this host, measured ~6.5 s at base; the stray's 120 s sleep outlasts this grace, so expiry can never satisfy settleSawDead
    (runtime.harnesses as Map<string, Harness>).set("tracked", tracked);
    runtime.configs.run.aliases.architect = {
      harness: "tracked",
      model: "tracked-model",
    };
    await runtime.store.ensureLayout();
    const planPath = path.join(runtime.store.goalDir, "plan.md");
    fs.writeFileSync(planPath, "# Plan\n", "utf8");

    let settleSawDead = false;
    try {
      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: dir,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...agentVars, plan_path: planPath },
        expectation: "any",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 100 },
        settle: async () => {
          const strayPid = await waitForPid(
            path.join(dir, "tracked-stray.pid"),
          );
          // Instantaneous check: waitDead would block until the reap lands.
          settleSawDead = !hostOs().isProcessAlive(strayPid);
          return {};
        },
      });
      expect(result.record.stop?.kind).toBe("infra");
      const strayPid = await waitForPid(path.join(dir, "tracked-stray.pid"));
      expect(await waitDead([strayPid])).toEqual([]);
      expect(settleSawDead).toBe(true);
    } finally {
      // A survivor of a failed reap outlives the test by design (120 s sleep)
      // and is killed here by its recorded pid group.
      if (fs.existsSync(path.join(dir, "tracked-stray.pid"))) {
        try {
          const strayPid = Number(
            fs.readFileSync(path.join(dir, "tracked-stray.pid"), "utf8").trim(),
          );
          killGroupBestEffort(strayPid || undefined);
        } catch {
          // best-effort stray cleanup
        }
      }
      await reapGateProcesses(dir);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
