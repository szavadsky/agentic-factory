/**
 * Shared fixtures for the turn seam reap tests: the acpx runtime and
 * script builders, and the non-reaping harness.
 */
import fs from "node:fs";
import path from "node:path";
import { newSeamId } from "../../src/core/seam-marker.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";
import { emptyUsage } from "../../src/harness/fake/index.js";
import type {
  Caps,
  Harness,
  SessionRef,
  TurnRequest,
  TurnResult,
} from "../../src/harness/types.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";
import { seamEnv, spawnObservedSleeper } from "../helpers/process.js";

// Spawn allowance plus room for test setup, so deadlines do not fire before setup completes.
export const SETUP_ALLOWANCE_MS = SPAWN_ALLOWANCE_MS + 2_000;
export const READY_TIMEOUT_MS = 5_000 + SPAWN_ALLOWANCE_MS;

export function acpxRuntime(dir: string, binary: string): AcpxRuntime {
  return {
    id: "acpx-seam",
    command: { binary, prefix: [] },
    acpx: { agent: "test", env: {} },
    retention: "short",
    sessionDir: dir,
    activePids: new Map(),
  };
}

export const agentVars = {
  turn: "boundary",
  iteration: "1",
  intent_path: "/g/intent.md",
  plan_path: "/g/plan.md",
  checkout: "/wt",
  pack_path: "/g/pack.md",
  digest_path: "",
  steers_index: "none",
};

/** A harness that leaves strays without reaping, proving the kernel backstop. */
export class NoReapHarness implements Harness {
  readonly id = "noreap";
  private counter = 0;

  async caps(): Promise<Caps> {
    return {
      resume: true,
      resumeAcrossModels: true,
      compact: "local",
      structuredOutput: "none",
      usage: { cache: true, cost: true },
    };
  }

  async turn(req: TurnRequest): Promise<TurnResult> {
    const stray = await spawnObservedSleeper({
      cwd: req.cwd,
      env: seamEnv(newSeamId()),
      lifetimeMs: 120_000,
    });
    fs.writeFileSync(
      path.join(req.cwd, "noreap-stray.json"),
      JSON.stringify(stray),
    );
    if (req.outcomePath) {
      fs.mkdirSync(path.dirname(req.outcomePath), { recursive: true });
      fs.writeFileSync(
        req.outcomePath,
        JSON.stringify({ status: "done", summary: "ok" }),
      );
    }
    const model = req.model;
    const session: SessionRef = {
      harness: this.id,
      id: `noreap-${++this.counter}`,
      cwd: req.cwd,
      model,
      lastRequestStartedAt: new Date().toISOString(),
      retentionTier: "short",
      compacted: false,
    };
    const stop = { kind: "done" } as const;
    const usage = emptyUsage();
    return { stop, text: "", usage, session, model, attempts: [] };
  }
}
