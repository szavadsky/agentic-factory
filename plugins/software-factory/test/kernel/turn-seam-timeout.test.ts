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
import { seamEnv, waitDead } from "../helpers/process.js";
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
    const script = [
      `${DETACH} sleep 10 </dev/null >/dev/null 2>&1 &`,
      `echo $! > ${quote(strayFile)}`,
      "wait",
    ].join("\n");
    const seamId = newSeamId();
    const child = spawn("bash", ["-c", script], {
      cwd: req.cwd,
      detached: true,
      stdio: "ignore",
      env: seamEnv(seamId),
    });
    const release = trackSeamGroup(req.cwd, child.pid!, seamId);
    const exited = new Promise<void>((resolve) => {
      child.on("close", () => resolve());
    });
    req.signal?.addEventListener(
      "abort",
      () => {
        // The kill and its grace take a beat; the tracked group (and with
        // it the stray's exemption) is still live when the kernel's
        // synthesized timeout returns.
        setTimeout(() => killGroupBestEffort(child.pid), 2000);
      },
      { once: true },
    );
    await exited;
    await reapSeamStrays();
    // A reap is not instantaneous (SIGTERM grace, then SIGKILL); the settle
    // hook must not race ahead of it.
    await new Promise<void>((resolve) => setTimeout(resolve, 500));
    release();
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
          const strayPid = Number(
            fs.readFileSync(path.join(dir, "tracked-stray.pid"), "utf8").trim(),
          );
          // Instantaneous check: waitDead would block until the reap lands.
          settleSawDead = !hostOs().isProcessAlive(strayPid);
          return {};
        },
      });
      expect(result.record.stop?.kind).toBe("infra");
      const strayPid = Number(
        fs.readFileSync(path.join(dir, "tracked-stray.pid"), "utf8").trim(),
      );
      expect(await waitDead([strayPid])).toEqual([]);
      expect(settleSawDead).toBe(true);
    } finally {
      await reapGateProcesses(dir);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
