import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { AcpxConfig } from "../../src/harness/acpx/config.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import type { KillEvidence } from "../../src/harness/types.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";
import { waitForPid } from "../helpers/process.js";
import { request } from "./acpx-request.js";
import { createAcpxStub } from "./acpx-stub.js";

const AGENT_A_ACPX: AcpxConfig = {
  agent: "agent-a",
  effort: {
    configId: "thought_level",
  },
};

const AGENT_B_ACPX: AcpxConfig = {
  agent: "agent-b",
  effort: {
    configId: "reasoning_effort",
  },
  usage: { cache: true },
};

function expectDead(pid: number): void {
  expect(() => process.kill(pid, 0)).toThrow();
}

function acpxHarnessPromptResultPrecedencePart1() {
  function turnOn(
    stub: ReturnType<typeof createAcpxStub>,
    prompt: string,
    extra: Record<string, unknown> = {},
  ) {
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_A_ACPX,
      // Zero backoff keeps the retries (same attempts) with no wait at all.
      retry: { baseDelayMs: 0, maxDelayMs: 0 },
    });
    return harness.turn(request(path.dirname(stub.binary), prompt, extra));
  }

  it("returns done and reads the outcome when exit 5 follows a valid result", async () => {
    const stub = createAcpxStub({
      usage: {
        inputTokens: 11,
        outputTokens: 7,
        cachedReadTokens: 3,
        cachedWriteTokens: 2,
      },
      promptExitCode: 5,
    });
    try {
      const result = await turnOn(stub, "Say [[text:COMPLETE]]");
      expect(result.stop).toEqual({ kind: "done" });
      expect(result.text).toBe("COMPLETE");
      expect(result.usage).toMatchObject({
        in: 11,
        out: 7,
        cacheRead: 3,
        cacheWrite5m: 2,
      });
      expect(result.session?.id).toMatch(/^agent-a-/);
    } finally {
      stub.cleanup();
    }
  });

  return { turnOn };
}

function acpxHarnessPromptResultPrecedencePart2(
  scope: ReturnType<typeof acpxHarnessPromptResultPrecedencePart1>,
) {
  const { turnOn } = scope;
  it("carries exit details when exit 5 has no prompt result", async () => {
    const stub = createAcpxStub({
      promptExitCode: 5,
      omitPromptResult: true,
    });
    try {
      const result = await turnOn(stub, "Say [[text:INCOMPLETE]]");
      expect(result.stop).toMatchObject({ kind: "infra", cause: "crash" });
      if (result.stop.kind !== "infra")
        throw new Error("expected an infra stop");
      expect(result.stop.details).toContain("exit 5, signal none");
      expect(result.stop.details).toContain("cli pid ");
    } finally {
      stub.cleanup();
    }
  });

  it("keeps an ACP error frame over a parsed result", async () => {
    const stub = createAcpxStub({
      promptExitCode: 5,
      errorAfterResult: {
        code: -32603,
        message: "agent transport crashed",
      },
    });
    try {
      const result = await turnOn(stub, "Say [[text:COMPLETE]]");
      expect(result.stop.kind).toBe("infra");
      if (result.stop.kind !== "infra")
        throw new Error("expected an infra stop");
      expect(result.stop.cause).toBe("crash");
      expect(result.stop.details).toContain("exit 5");
      expect(result.stop.details).toContain("agent transport crashed");
    } finally {
      stub.cleanup();
    }
  });
}

function acpxHarnessPromptResultPrecedencePart3(
  scope: ReturnType<typeof acpxHarnessPromptResultPrecedencePart1>,
) {
  const { turnOn } = scope;
  it("classifies a transport error frame as transient network", async () => {
    const cases = [
      {
        message: "fetch failed ECONNRESET",
        needle: "fetch failed ECONNRESET",
      },
      {
        message: "connect ECONNREFUSED 127.0.0.1:443",
        needle: "connect ECONNREFUSED",
      },
      {
        message: "ECONNABORTED: The operation was aborted",
        needle: "ECONNABORTED",
      },
    ] as const;
    for (const testCase of cases) {
      const stub = createAcpxStub({
        promptExitCode: 5,
        errorAfterResult: { code: -32603, message: testCase.message },
      });
      try {
        const result = await turnOn(stub, "Say [[text:COMPLETE]]");
        expect(result.stop.kind).toBe("infra");
        if (result.stop.kind !== "infra")
          throw new Error("expected an infra stop");
        expect(result.stop.cause).toBe("network");
        expect(result.stop.details).toContain(testCase.needle);
        // Zero backoff keeps every retry: the primary plus two retries.
        expect(result.attempts).toHaveLength(3);
      } finally {
        stub.cleanup();
      }
    }
  });

  it("keeps an abort timeout over a parsed result", async () => {
    const stub = createAcpxStub({ hangAfterResult: true });
    try {
      const result = await turnOn(stub, "Say [[text:COMPLETE]]", {
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 250 },
      });
      expect(result.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details: "abort timeout 250ms exceeded",
      });
    } finally {
      stub.cleanup();
    }
  });

  it("names the response tier when silence outlives the first-frame bound", async () => {
    const stub = createAcpxStub({});
    try {
      const result = await turnOn(stub, "Say [[mode:hang]]", {
        timeouts: { responseMs: 150, noProgressMs: 0, abortMs: 30_000 },
      });
      expect(result.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details: "response timeout 150ms exceeded",
      });
      // Silent turn with no live process ends at response limit and retries.
      expect(result.attempts).toHaveLength(3);
    } finally {
      stub.cleanup();
    }
  });

  it("records stderr, last stdout lines and provenance when SIGINT kills the child mid-turn", async () => {
    const stub = createAcpxStub({});
    try {
      const result = await turnOn(stub, "Say [[mode:sigint]]");
      expect(result.stop).toMatchObject({
        kind: "infra",
        cause: "killed",
        details: expect.stringContaining("exit 130, signal none"),
      });
      const evidence = (result.stop as { evidence?: KillEvidence }).evidence;
      expect(evidence?.stderrTail).toContain("[acpx] interrupted");
      expect(evidence?.stderrTail).not.toContain("hunter2secret");
      expect(evidence?.transcriptTail.at(-1)).toContain("agent_message_chunk");
      expect(evidence?.provenance).toMatchObject({
        origin: "external",
        timeoutTier: "none",
        abortSignal: "not-fired",
      });
      expect(evidence?.provenance.missing.join(" ")).toContain("sender");
    } finally {
      stub.cleanup();
    }
  });

  it("ends a silent unprobeable turn at the no-progress tier instead of waiting for abort", async () => {
    const stub = createAcpxStub({ steer: "refuse" });
    try {
      // Three fires must outlast the stub's spawn, or the kill beats its record.
      const noProgressMs = Math.ceil(SPAWN_ALLOWANCE_MS / 2);
      const abortMs = Math.max(60_000, 4 * noProgressMs);
      const started = Date.now();
      const result = await turnOn(stub, "Say [[mode:hang]]", {
        timeouts: { responseMs: 0, noProgressMs, abortMs },
        silenceProbe: { text: "probe text", parseMinutes: () => undefined },
      });
      const elapsed = Date.now() - started;
      // Several no-progress rounds pass silently, then the third fire ends the
      // turn naming the unprobeable silence.
      expect(elapsed).toBeGreaterThanOrEqual(2 * noProgressMs);
      expect(elapsed).toBeLessThan(abortMs);
      expect(result.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details: expect.stringMatching(
          new RegExp(
            String.raw`^no-progress timeout ${noProgressMs}ms exceeded \(probe: unprobeable: acpx steer failed: exit 1; last progress \d+s ago\)$`,
          ),
        ),
      });
      // Only setup and one prompt remain after excluding control commands.
      expect(
        stub
          .invocations()
          .filter(
            (args) => !args.includes("cancel") && !args.includes("steer"),
          ),
      ).toHaveLength(2);
      expect(
        stub
          .records()
          .filter((record) => record.prompt?.includes("[[mode:hang]]")),
      ).toHaveLength(1);
    } finally {
      stub.cleanup();
    }
  });

  it("never steers a silent turn that carries no probe", async () => {
    const stub = createAcpxStub({ steer: "accept" });
    try {
      const noProgressMs = Math.ceil(SPAWN_ALLOWANCE_MS / 2);
      const abortMs = Math.max(60_000, 4 * noProgressMs);
      const result = await turnOn(stub, "Say [[mode:hang]]", {
        timeouts: { responseMs: 0, noProgressMs, abortMs },
      });
      expect(result.stop).toMatchObject({
        cause: "timeout",
        details: expect.stringContaining("the turn carries no probe"),
      });
      expect(
        stub.invocations().filter((args) => args.includes("steer")),
      ).toHaveLength(0);
    } finally {
      stub.cleanup();
    }
  });
}

function acpxHarnessPromptResultPrecedencePart4(
  scope: ReturnType<typeof acpxHarnessPromptResultPrecedencePart1>,
) {
  const { turnOn } = scope;
  it("keeps refusal and truncation kinds under exit 5", async () => {
    const cases = [
      { stopReason: "refusal", stop: { kind: "refusal" } },
      {
        stopReason: "max_tokens",
        stop: { kind: "truncated", cause: "max-tokens" },
      },
      {
        stopReason: "max_turns",
        stop: { kind: "truncated", cause: "turn-limit" },
      },
    ] as const;
    for (const testCase of cases) {
      const stub = createAcpxStub({
        stopReason: testCase.stopReason,
        promptExitCode: 5,
      });
      try {
        const result = await turnOn(stub, "Say [[text:CUT]]");
        expect(result.stop).toEqual(testCase.stop);
      } finally {
        stub.cleanup();
      }
    }
  });
}

function registerAcpxHarnessPart22(): void {
  it("maps a cancelled stop reason to cancelled even though acpx exits 0", async () => {
    const stub = createAcpxStub();
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-b",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_B_ACPX,
    });
    try {
      const result = await harness.turn(
        request(path.dirname(stub.binary), "[[mode:cancelled]]"),
      );
      expect(result.stop).toEqual({ kind: "cancelled" });
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessPart23(): void {
  it("starts de novo instead of reusing a session bound to another cwd", async () => {
    const stub = createAcpxStub();
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_A_ACPX,
    });
    try {
      const cwd = path.dirname(stub.binary);
      const first = await harness.turn(request(cwd, "first"));
      const elsewhere = path.join(cwd, "elsewhere");
      fs.mkdirSync(elsewhere, { recursive: true });
      const second = await harness.turn(
        request(elsewhere, "second [[text:ALPHA]]", {
          session: first.session,
        }),
      );
      expect(second.stop).toEqual({ kind: "done" });
      expect(second.text).toBe("ALPHA");
      expect(first.session?.id).toBeDefined();
      expect(second.session?.id).not.toBe(first.session?.id);
      expect(second.session?.cwd).toBe(elsewhere);
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessPart24(): void {
  it("abort kills the prompt child and reports cancelled", async () => {
    const stub = createAcpxStub();
    const cwd = path.dirname(stub.binary);
    const pidFile = path.join(cwd, "child.pid");
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_A_ACPX,
      // The stub reports its pid through this entry env; no parent variable
      // reaches a child unless the harness entry names it.
      options: { env: { ACPX_STUB_PID_FILE: pidFile } },
    });
    try {
      const controller = new AbortController();
      const pending = harness.turn(
        request(cwd, "[[mode:hang]]", {
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 60_000 },
          signal: controller.signal,
        }),
      );
      const pid = await waitForPid(pidFile);
      controller.abort();
      const result = await pending;
      expect(result.stop).toEqual({ kind: "cancelled" });
      expect(result.attempts).toHaveLength(1);
      expectDead(pid);
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessPart25(): void {
  it("abort after resolve is a no-op", async () => {
    const stub = createAcpxStub();
    const cwd = path.dirname(stub.binary);
    const pidFile = path.join(cwd, "child.pid");
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_A_ACPX,
      options: { env: { ACPX_STUB_PID_FILE: pidFile } },
    });
    try {
      const controller = new AbortController();
      const result = await harness.turn(
        request(cwd, "hello", {
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 60_000 },
          signal: controller.signal,
        }),
      );
      expect(result.stop).toEqual({ kind: "done" });
      const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
      // The turn reaped its own child; the abort below has nothing to kill.
      expectDead(pid);
      controller.abort();
      expect(result.stop).toEqual({ kind: "done" });
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessPart26(): void {
  it("a pre-aborted signal reports cancelled without spawning", async () => {
    const stub = createAcpxStub();
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_A_ACPX,
    });
    try {
      const controller = new AbortController();
      controller.abort();
      const result = await harness.turn(
        request(path.dirname(stub.binary), "hello", {
          signal: controller.signal,
        }),
      );
      expect(result.stop).toEqual({ kind: "cancelled" });
      expect(stub.invocations()).toHaveLength(0);
    } finally {
      stub.cleanup();
    }
  });
}

describe("AcpxHarness", () => {
  registerAcpxHarnessPart22();

  registerAcpxHarnessPart23();

  registerAcpxHarnessPart24();

  registerAcpxHarnessPart25();

  registerAcpxHarnessPart26();
});

describe("AcpxHarness prompt result precedence", () => {
  const scope1 = acpxHarnessPromptResultPrecedencePart1();
  acpxHarnessPromptResultPrecedencePart2(scope1);
  acpxHarnessPromptResultPrecedencePart3(scope1);
  acpxHarnessPromptResultPrecedencePart4(scope1);
});
