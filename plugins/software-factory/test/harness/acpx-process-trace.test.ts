/**
 * The acpx crash record's process attribution: the CLI, queue owner and agent
 * sampled from acpx's own state at prompt start and exit, and the crash line
 * the stop carries so the next tree-kill names its first death.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import type { OsProcess } from "../../src/core/os/types.js";
import { classifyAcpxTurn } from "../../src/harness/acpx/classify.js";
import {
  processTraceDetails,
  sampleAcpxProcesses,
} from "../../src/harness/acpx/turn/processes.js";
import type {
  AcpxProcessSample,
  AcpxProcessTrace,
} from "../../src/harness/acpx/types.js";
import { zeroUsage } from "../../src/harness/usage.js";
import { waitDead } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";

const HOLD = "setInterval(() => {}, 1_000);";
const NAME = "agent-trace-test";
const RECORD_ID = "2f724ceb-2ba3-4919-b759-51defc091efb";

/** A live child standing in for one process of the acpx chain. */
function hold(): { pid: number; stop(): void } {
  const child = spawn(process.execPath, ["-e", HOLD], { stdio: "ignore" });
  const pid = child.pid;
  if (pid === undefined) throw new Error("the holder child did not start");
  return {
    pid,
    stop: () => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    },
  };
}

function writeRecord(
  home: string,
  opts: {
    agentPid?: number;
    startedAt?: string;
    exit?: {
      code?: number | null;
      signal?: string | null;
      at?: string;
      reason?: string;
    };
  } = {},
): void {
  const sessions = path.join(home, ".acpx", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const record: Record<string, unknown> = {
    schema: "acpx.session.v1",
    acpx_record_id: RECORD_ID,
    acp_session_id: "ses-test",
    name: NAME,
    cwd: home,
    closed: false,
  };
  if (opts.agentPid !== undefined) record.pid = opts.agentPid;
  if (opts.startedAt !== undefined) record.agent_started_at = opts.startedAt;
  if (opts.exit) {
    if (opts.exit.code !== undefined) {
      record.last_agent_exit_code = opts.exit.code;
    }
    if (opts.exit.signal !== undefined) {
      record.last_agent_exit_signal = opts.exit.signal;
    }
    if (opts.exit.at !== undefined) record.last_agent_exit_at = opts.exit.at;
    if (opts.exit.reason !== undefined) {
      record.last_agent_disconnect_reason = opts.exit.reason;
    }
  }
  fs.writeFileSync(
    path.join(sessions, `${RECORD_ID}.json`),
    JSON.stringify(record),
  );
}

function writeLock(
  home: string,
  pid: number,
  heartbeatAt: string,
  identity?: { kind: string; value: string },
): void {
  const queues = path.join(home, ".acpx", "queues");
  fs.mkdirSync(queues, { recursive: true });
  const key = createHash("sha256").update(RECORD_ID).digest("hex").slice(0, 24);
  fs.writeFileSync(
    path.join(queues, `${key}.lock`),
    JSON.stringify({
      pid,
      sessionId: RECORD_ID,
      createdAt: new Date().toISOString(),
      heartbeatAt,
      queueDepth: 0,
      ...(identity ? { processIdentity: identity } : {}),
    }),
  );
}

/** A trace shaped like a tree-killed mid-stream turn, for classification tests. */
function killedTrace(): AcpxProcessTrace {
  return {
    start: {
      at: "2026-12-08T20:48:00.000Z",
      cliPid: 61068,
      queueOwner: {
        pid: 87908,
        alive: true,
        heartbeatAt: "2026-12-08T20:49:22.642Z",
      },
      agent: { pid: 43848, alive: true },
    },
    end: {
      at: "2026-12-08T20:49:26.500Z",
      cliPid: 61068,
      queueOwner: {
        pid: 87908,
        alive: false,
        heartbeatAt: "2026-12-08T20:49:22.642Z",
      },
      agent: { pid: 43848, alive: false },
    },
  };
}

describe("acpx process attribution", () => {
  it("samples live CLI, queue-owner and agent pids with the owner heartbeat", async () => {
    const home = makeTmp("acpx-trace-live-");
    const cli = hold();
    const owner = hold();
    const agent = hold();
    const heartbeatAt = new Date(Date.now() - 4_000).toISOString();
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    try {
      writeRecord(home, { agentPid: agent.pid, startedAt });
      writeLock(home, owner.pid, heartbeatAt);

      const sampled = sampleAcpxProcesses({
        sessionName: NAME,
        cliPid: cli.pid,
        homeDir: home,
      });

      expect(sampled.recordId).toBe(RECORD_ID);
      expect(sampled.sample.cliPid).toBe(cli.pid);
      expect(sampled.sample.queueOwner).toEqual({
        pid: owner.pid,
        alive: true,
        heartbeatAt,
      });
      expect(sampled.sample.agent).toEqual({
        pid: agent.pid,
        alive: true,
        startedAt,
      });
    } finally {
      cli.stop();
      owner.stop();
      agent.stop();
    }
  });

  it("reads a live queue owner whose windows-creation identity matches the row start", () => {
    const home = makeTmp("acpx-trace-identity-match-");
    const owner = hold();
    const startedAt = Date.parse("2026-12-08T02:26:42.001Z");
    let rows: OsProcess[] = [
      { pid: owner.pid, ppid: 0, pgid: owner.pid, startedAt },
    ];
    const table = spyOn(hostOs(), "processes").mockImplementation(() => rows);
    try {
      writeRecord(home, {});
      writeLock(home, owner.pid, new Date().toISOString(), {
        kind: "windows-creation",
        value: "2026-12-08T02:26:42.0017170Z",
      });

      const matched = sampleAcpxProcesses({
        sessionName: NAME,
        cliPid: 123,
        homeDir: home,
      });
      expect(matched.sample.queueOwner?.alive).toBe(true);

      rows = [
        {
          pid: owner.pid,
          ppid: 0,
          pgid: owner.pid,
          startedAt: startedAt + 1_000,
        },
      ];
      const atTolerance = sampleAcpxProcesses({
        sessionName: NAME,
        cliPid: 123,
        homeDir: home,
      });
      expect(atTolerance.sample.queueOwner?.alive).toBe(true);
    } finally {
      table.mockRestore();
      owner.stop();
    }
  });

  it("reads a reused queue-owner pid as gone when the row start differs from its windows-creation identity", () => {
    const home = makeTmp("acpx-trace-identity-reused-");
    const owner = hold();
    const startedAt = Date.parse("2026-12-08T02:26:42.001Z");
    const table = spyOn(hostOs(), "processes").mockImplementation(() => [
      {
        pid: owner.pid,
        ppid: 0,
        pgid: owner.pid,
        startedAt: startedAt + 60_000,
      },
    ]);
    try {
      writeRecord(home, {});
      writeLock(home, owner.pid, new Date().toISOString(), {
        kind: "windows-creation",
        value: "2026-12-08T02:26:42.0017170Z",
      });

      const sampled = sampleAcpxProcesses({
        sessionName: NAME,
        cliPid: 123,
        homeDir: home,
      });
      expect(sampled.sample.queueOwner?.alive).toBe(false);
      expect(table.mock.calls.length).toBe(1);
    } finally {
      table.mockRestore();
      owner.stop();
    }
  });

  it("keeps plain liveness for a queue-owner identity kind it cannot compare", () => {
    const home = makeTmp("acpx-trace-identity-unknown-");
    const owner = hold();
    const startedAt = Date.parse("2026-12-08T02:26:42.001Z");
    const table = spyOn(hostOs(), "processes").mockImplementation(() => [
      {
        pid: owner.pid,
        ppid: 0,
        pgid: owner.pid,
        startedAt: startedAt + 60_000,
      },
    ]);
    try {
      writeRecord(home, {});
      writeLock(home, owner.pid, new Date().toISOString(), {
        kind: "unknown-kind",
        value: "2026-12-08T02:26:42.0017170Z",
      });

      const sampled = sampleAcpxProcesses({
        sessionName: NAME,
        cliPid: 123,
        homeDir: home,
      });
      expect(sampled.sample.queueOwner?.alive).toBe(true);
    } finally {
      table.mockRestore();
      owner.stop();
    }
  });

  it("keeps plain liveness when the queue-owner's process row has no start time", () => {
    const home = makeTmp("acpx-trace-identity-nostart-");
    const owner = hold();
    const table = spyOn(hostOs(), "processes").mockImplementation(() => [
      { pid: owner.pid, ppid: 0, pgid: owner.pid },
    ]);
    try {
      writeRecord(home, {});
      writeLock(home, owner.pid, new Date().toISOString(), {
        kind: "windows-creation",
        value: "2026-12-08T02:26:42.0017170Z",
      });

      const sampled = sampleAcpxProcesses({
        sessionName: NAME,
        cliPid: 123,
        homeDir: home,
      });
      expect(sampled.sample.queueOwner?.alive).toBe(true);
    } finally {
      table.mockRestore();
      owner.stop();
    }
  });

  it("names a gone owner with a frozen heartbeat and a gone agent at exit", async () => {
    const home = makeTmp("acpx-trace-dead-");
    const cli = hold();
    const owner = hold();
    const agent = hold();
    const heartbeatAt = new Date(Date.now() - 8_000).toISOString();
    try {
      writeRecord(home, {
        agentPid: agent.pid,
        startedAt: new Date(Date.now() - 60_000).toISOString(),
      });
      writeLock(home, owner.pid, heartbeatAt);
      const start = sampleAcpxProcesses({
        sessionName: NAME,
        cliPid: cli.pid,
        homeDir: home,
      });

      cli.stop();
      owner.stop();
      agent.stop();
      await waitDead([cli.pid, owner.pid, agent.pid]);

      const end = sampleAcpxProcesses({
        sessionName: NAME,
        cliPid: cli.pid,
        homeDir: home,
        recordId: start.recordId,
      });
      expect(end.sample.queueOwner?.alive).toBe(false);
      expect(end.sample.agent?.alive).toBe(false);

      const details = processTraceDetails({
        start: start.sample,
        end: end.sample,
      });
      expect(details).toContain(`cli pid ${cli.pid} exited`);
      expect(details).toContain(`queue owner pid ${owner.pid} gone`);
      expect(details).toContain(`heartbeat ${heartbeatAt}`);
      expect(details).toContain("unchanged since prompt start");
      expect(details).toContain(`agent pid ${agent.pid} gone`);
    } finally {
      cli.stop();
      owner.stop();
      agent.stop();
    }
  });

  it("names the agent's own recorded exit when the record no longer holds its pid", () => {
    const home = makeTmp("acpx-trace-agent-exit-");
    const owner = hold();
    const startedAt = "2026-12-08T20:47:07.565Z";
    const exitAt = "2026-12-08T20:49:25.000Z";
    try {
      writeRecord(home, {
        startedAt,
        exit: { code: 1, at: exitAt, reason: "process_exit" },
      });
      writeLock(home, owner.pid, new Date().toISOString());

      const sampled = sampleAcpxProcesses({
        sessionName: NAME,
        cliPid: 123,
        homeDir: home,
      });
      expect(sampled.sample.agent).toBeUndefined();
      expect(sampled.sample.agentExit).toEqual({
        code: 1,
        at: exitAt,
        reason: "process_exit",
      });

      const details = processTraceDetails({
        start: sampled.sample,
        end: sampled.sample,
      });
      expect(details).toContain(`agent exited 1 at ${exitAt} (process_exit)`);
      expect(details).toContain(`queue owner pid ${owner.pid} alive`);
    } finally {
      owner.stop();
    }
  });

  it("records missing state as a named gap instead of failing the turn", () => {
    const home = makeTmp("acpx-trace-missing-");
    const sampled = sampleAcpxProcesses({
      sessionName: "no-such-session",
      cliPid: 4242,
      homeDir: home,
    });
    expect(sampled.recordId).toBeUndefined();
    expect(sampled.sample).toMatchObject({
      cliPid: 4242,
      queueOwnerNote: "no session record",
      agentNote: "no session record",
    });

    const details = processTraceDetails({
      start: sampled.sample,
      end: sampled.sample,
    });
    expect(details).toContain("queue owner not recorded (no session record)");
    expect(details).toContain("agent not recorded (no session record)");
  });

  it("attaches the process line to a crash only and keeps it under the cap", () => {
    const trace = killedTrace();
    const crash = classifyAcpxTurn({
      summary: { text: "", usage: zeroUsage(), errors: [] },
      code: 1,
      signal: null,
      timedOut: false,
      stderr: `${"x".repeat(2_000)} last line`,
      attribution: trace,
    });
    expect(crash.kind).toBe("infra");
    if (crash.kind !== "infra") throw new Error("expected an infra stop");
    expect(crash.cause).toBe("crash");
    expect(crash.details?.length ?? 0).toBeLessThanOrEqual(501);
    expect(crash.details?.startsWith("exit 1, signal none: …")).toBe(true);
    expect(crash.details).toContain("last line");
    expect(crash.details).toContain("cli pid 61068 exited");
    expect(crash.details).toContain("queue owner pid 87908 gone");
    expect(crash.details).toContain("heartbeat 2026-12-08T20:49:22.642Z");
    expect(crash.details?.endsWith("agent pid 43848 gone")).toBe(true);

    const timeout = classifyAcpxTurn({
      summary: { text: "", usage: zeroUsage(), errors: [] },
      code: null,
      signal: null,
      timedOut: true,
      timeoutTier: "no-progress",
      timeoutMs: 100,
      attribution: trace,
    });
    expect(JSON.stringify(timeout)).not.toContain("cli pid");
    expect(
      classifyAcpxTurn({
        summary: {
          text: "",
          usage: zeroUsage(),
          stopReason: "end_turn",
          errors: [],
        },
        code: 0,
        signal: null,
        timedOut: false,
        attribution: trace,
      }),
    ).toEqual({ kind: "done" });
  });

  it("keeps the start pid when the lock is gone at exit", () => {
    const start: AcpxProcessSample = {
      at: "2026-12-08T20:48:00.000Z",
      cliPid: 61068,
      queueOwner: { pid: 87908, alive: true },
      agent: { pid: 43848, alive: true },
    };
    const end: AcpxProcessSample = {
      at: "2026-12-08T20:49:26.500Z",
      cliPid: 61068,
      queueOwnerNote: "no readable lock",
      agentNote: "no session record",
    };
    const details = processTraceDetails({ start, end });
    expect(details).toContain(
      "queue owner pid 87908 at prompt start, no readable lock at exit",
    );
    expect(details).toContain(
      "agent pid 43848 at prompt start, no session record at exit",
    );
  });
});
