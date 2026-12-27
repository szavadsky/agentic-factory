/**
 * Shared seam for the acpx turn-liveness suites: live child scripts run
 * through the real prompt process, plus the kernel-turn harness over them.
 */

import { AcpxTranscriptParser } from "../../src/harness/acpx/transcript.js";
import { classifyProcess } from "../../src/harness/acpx/turn/attempts.js";
import { runPromptProcess } from "../../src/harness/acpx/turn/process.js";
import type { ChildGroupClaim } from "../../src/core/types.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";
import { emptyUsage } from "../../src/harness/fake/index.js";
import type {
  Caps,
  Harness,
  TurnRequest,
  TurnResult,
} from "../../src/harness/types.js";

/** A child that writes nothing and never exits: the silent turn's reproduction. */
export const SILENT_SCRIPT = "setInterval(() => {}, 1_000);\n";

/** A descendant that inherits its parent's stdout/stderr and outlives it. */
export const SURVIVOR_SCRIPT = "setInterval(() => {}, 1_000);\n";

/**
 * A leader that leaves a detached survivor holding its inherited stdio, the
 * shape of a dead tool process: our `close` waits on pipes the survivor owns.
 */
export function orphanedStdioScript(
  survivorPidFile: string,
  survivorScript: string,
  cliPidFile: string,
): string {
  return `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(cliPidFile)}, String(process.pid));
const survivor = spawn(process.execPath, [${JSON.stringify(survivorScript)}], {
  detached: true,
  stdio: "inherit",
  windowsHide: true,
});
fs.writeFileSync(${JSON.stringify(survivorPidFile)}, String(survivor.pid));
survivor.unref();
setInterval(() => {}, 1_000);
`;
}

function runtimeForScript(dir: string): AcpxRuntime {
  return {
    id: "acpx-liveness",
    command: { binary: process.execPath, prefix: [] },
    acpx: { agent: "test", env: {} },
    retention: "short",
    sessionDir: dir,
    activePids: new Map(),
  };
}

export function runScript(
  dir: string,
  script: string,
  timeouts: { responseMs: number; noProgressMs: number; abortMs: number },
  name: string,
) {
  const runtime = runtimeForScript(dir);
  const parser = new AcpxTranscriptParser();
  const pending = runPromptProcess({
    runtime,
    config: runtime.acpx,
    args: [script],
    cwd: dir,
    timeouts,
    parser,
    sessionName: name,
  });
  return { runtime, parser, pending };
}

/** Kills a pid best-effort; the turn's own reap may already have taken it. */
export function kill(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

export const vars = {
  turn: "boundary",
  iteration: "1",
  intent_path: "/g/intent.md",
  plan_path: "/g/plan.md",
  checkout: "/wt",
  pack_path: "/g/pack.md",
  digest_path: "",
  steers: "none",
  steers_index: "none",
};

/**
 * The acpx prompt seam behind a kernel turn: the silent child runs through
 * the real process and classification path, so the chain sees exactly the
 * stop the adapter would report.
 */
export class PromptChildHarness implements Harness {
  readonly pids = new Map<string, ChildGroupClaim>();
  private counter = 0;

  constructor(
    readonly id: string,
    private readonly script: string,
    private readonly sessionDir: string,
  ) {}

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
    const runtime = {
      ...runtimeForScript(this.sessionDir),
      id: this.id,
      activePids: this.pids,
    };
    const name = `${this.id}-${++this.counter}`;
    const parser = new AcpxTranscriptParser();
    const processResult = await runPromptProcess({
      runtime,
      config: runtime.acpx,
      args: [this.script],
      cwd: req.cwd,
      timeouts: req.timeouts,
      parser,
      signal: req.signal,
      sessionName: name,
      onDeadline: req.onDeadline,
    });
    const stop = classifyProcess(processResult, parser.result(), req.timeouts);
    return {
      stop,
      text: "",
      usage: emptyUsage(),
      model: req.model,
      session: {
        harness: this.id,
        id: name,
        cwd: req.cwd,
        model: req.model,
        lastRequestStartedAt: new Date().toISOString(),
        retentionTier: "short",
        compacted: false,
      },
      attempts: [{ model: req.model, stop, usage: emptyUsage() }],
    };
  }
}
