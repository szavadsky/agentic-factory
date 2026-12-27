import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { reapGateProcesses } from "../../src/core/seam-processes.js";
import { AcpxTranscriptParser } from "../../src/harness/acpx/transcript.js";
import { runPromptProcess } from "../../src/harness/acpx/turn/process.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";
import {
  HARNESS_KILL_GRACE_MS,
  HARNESS_LIVE_SETTLE_GRACE_MS,
  HARNESS_STDIN_SETTLE_MS,
  HARNESS_TERM_GRACE_MS,
  HARNESS_YIELD_GRACE_MS,
} from "../../src/harness/exit.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { boundaryTarget } from "../../src/kernel/flow-context.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";
import { spawnLiveSeam, waitDead, waitForPid } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";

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

// Post-yield budget for the shared exit chain plus slack for load-delayed replies.
const YIELD_EXIT_BOUND_MS =
  HARNESS_YIELD_GRACE_MS +
  HARNESS_STDIN_SETTLE_MS +
  HARNESS_TERM_GRACE_MS +
  HARNESS_KILL_GRACE_MS +
  5_000;

function killGroupBestEffort(pgid: number | undefined): void {
  if (pgid !== undefined && pgid > 1) hostOs().killGroup(pgid, "SIGKILL");
}

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

describe("harness exit lifecycle", () => {
  it("a yielded-never-exits fake ends its record within grace, not the wall", async () => {
    const root = makeTmp("harness-exit-fake-");
    const dir = path.join(root, "wt");
    fs.mkdirSync(dir, { recursive: true });
    const fake = new FakeHarness({ id: "fake" });
    const runtime = runtimeFor(fake, root);
    await runtime.store.ensureLayout();
    const planPath = path.join(runtime.store.goalDir, "plan.md");
    fs.writeFileSync(planPath, "# Plan\n", "utf8");
    // Yields (turn returns done, no outcome) but never exits.
    const liveChecks: number[] = [];
    fake.isLive = () => {
      liveChecks.push(Date.now());
      return true;
    };
    fake.waitExit = () => new Promise(() => {});
    let yieldedAtMs = 0;
    fake.script((req) => {
      yieldedAtMs = Date.now();
      return fakeTurnResult(req, { text: "yielded" });
    });
    // The wall runs from turn start, so pre-yield kernel setup under gate
    // load must not eat the grace window and truncate it to the wall.
    const wallMs = 15_000 + SPAWN_ALLOWANCE_MS;
    try {
      const startedMs = Date.now();
      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: dir,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...agentVars, plan_path: planPath },
        expectation: "any",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: wallMs },
      });
      const finishedMs = Date.now();
      expect(fake.calls).toHaveLength(1);
      expect(yieldedAtMs).toBeGreaterThan(0);
      expect(liveChecks.length).toBeGreaterThan(1);
      // The live-settle grace decision is the wait loop's end: from the first
      // liveness probe to the probe that ends the wait, before stray cleanup,
      // record commit and status refresh.
      const graceWaitMs = liveChecks[liveChecks.length - 1]! - liveChecks[0]!;
      expect(liveChecks[0]!).toBeGreaterThanOrEqual(yieldedAtMs);
      expect(graceWaitMs).toBeGreaterThanOrEqual(HARNESS_LIVE_SETTLE_GRACE_MS);
      expect(graceWaitMs).toBeLessThan(HARNESS_LIVE_SETTLE_GRACE_MS + 5_000);
      // Record and cleanup stay bounded too.
      expect(finishedMs - startedMs).toBeLessThan(20_000);
      expect(result.record.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details: `harness live-settle grace ${HARNESS_LIVE_SETTLE_GRACE_MS}ms exceeded`,
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "an acpx prompt result that never exits is killed within grace and still done",
    async () => {
      const dir = makeTmp("harness-exit-acpx-");
      const strayFile = path.join(dir, "stray.pid");
      const { pid: livePid, release: releaseLive } = spawnLiveSeam(dir);
      let strayPid: number | undefined;
      try {
        const runtime: AcpxRuntime = {
          id: "acpx-seam",
          command: { binary: "bash", prefix: [] },
          acpx: { agent: "test", env: {} },
          retention: "short",
          sessionDir: dir,
          activePids: new Map(),
        };
        const script = [
          `echo $$ > /dev/null`,
          `sh -c ${quote(`echo $$ > ${quote(strayFile)}; sleep 30`)} </dev/null >/dev/null 2>&1 &`,
          // The settled prompt result: request then its end_turn result.
          `echo ${quote(JSON.stringify({ method: "session/prompt", id: 1 }))}`,
          `echo ${quote(JSON.stringify({ id: 1, result: { stopReason: "end_turn", usage: { input: 5, output: 3 } } }))}`,
          `while [ ! -s ${quote(strayFile)} ]; do sleep 0.01; done`,
          // Yielded but never exits: only the shared grace may end it.
          `sleep 30`,
        ].join("\n");
        const started = Date.now();
        const result = await runPromptProcess({
          runtime,
          config: { agent: "test", env: {} },
          args: ["-c", script],
          cwd: dir,
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 30_000 },
          parser: new AcpxTranscriptParser(),
        });
        const elapsed = Date.now() - started;
        expect(result.timedOut).toBe(false);
        expect(elapsed).toBeLessThan(HARNESS_YIELD_GRACE_MS + 10_000);
        expect(elapsed).toBeLessThan(30_000);
        strayPid = await waitForPid(strayFile);
        expect(await waitDead([strayPid])).toEqual([]);
        expect(hostOs().isProcessAlive(livePid)).toBe(true);
      } finally {
        releaseLive();
        killGroupBestEffort(livePid);
        killGroupBestEffort(strayPid);
        await reapGateProcesses(dir);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
