import { describe, expect, it } from "bun:test";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import type { AcpxConfig } from "../../src/harness/acpx/config.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import {
  runAcpxCommand,
  type AcpxRuntime,
} from "../../src/harness/acpx/turn.js";
import type { Harness } from "../../src/harness/types.js";
import { compactSession } from "../../src/kernel/flow-context.js";
import { sessionCacheHot } from "../../src/kernel/sessions.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { installFakeClock } from "../helpers/fake-clock.js";
import { request } from "./acpx-request.js";
import { createAcpxStub } from "./acpx-stub.js";
import type { AcpxStub } from "./acpx-stub-types.js";

const WINDOWS = hostOs().platform === "windows";

const AGENT_A_ACPX: AcpxConfig = {
  agent: "agent-a",
  compact: true,
  effort: {
    configId: "thought_level",
  },
};

const AGENT_C_ACPX: AcpxConfig = {
  agent: "agent-c acp",
  raw: true,
  usage: { cache: true },
};

// A config that declares `usage` measures the turn. A stub that reports none is
// classified as a zero-usage infra/rate stop, and the fallback chain then retries
// the turn twice, which is what pushed these tests near bun's 5s default.
const AGENT_USAGE = {
  totalTokens: 120,
  inputTokens: 100,
  outputTokens: 20,
};

function runtimeFor(stub: AcpxStub, config: AcpxConfig): AcpxRuntime {
  return {
    id: config.agent,
    command: { binary: stub.binary, prefix: [] },
    sessionDir: path.dirname(stub.binary),
    acpx: config,
    retention: "short",
  };
}

/** The only kernel fields `compactSession` reads. */
function compactRuntime(harness: Harness): KernelRuntime {
  return {
    harnesses: new Map([[harness.id, harness]]),
  } as unknown as KernelRuntime;
}

describe("AcpxHarness session compaction", () => {
  registerAcpxHarnessSessionCompactionPart1();
  registerAcpxHarnessSessionCompactionPart2();
  registerAcpxHarnessSessionCompactionPart3();
  registerAcpxHarnessSessionCompactionPart4();
  registerAcpxHarnessSessionCompactionPart5();
  registerAcpxHarnessSessionCompactionPart6();
  registerAcpxHarnessSessionCompactionPart7();
  registerAcpxHarnessSessionCompactionPart8();
});

function registerAcpxHarnessSessionCompactionPart1(): void {
  it("runs /compact as the whole prompt on the named session and parses the summary", async () => {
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
      const command = await runAcpxCommand(
        runtimeFor(stub, AGENT_A_ACPX),
        AGENT_A_ACPX,
        first.session!,
        "/compact",
      );

      expect(command.summary.errors).toEqual([]);
      expect(command.summary.stopReason).toBe("end_turn");
      expect(command.summary.text).toContain("Compaction completed");

      const invocation = stub
        .records()
        .find((record) => record.prompt === "/compact")!.args;
      // No model prompt: no --model and the slash command is the only prompt.
      expect(invocation).not.toContain("--model");
      expect(invocation.slice(invocation.indexOf("-s"))).toEqual([
        "-s",
        first.session!.id,
        "-f",
        "-",
      ]);
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessSessionCompactionPart2(): void {
  it("returns a compacted ref and the next turn resumes the same session", async () => {
    const stub = createAcpxStub();
    const options = {
      retention: "short" as const,
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_A_ACPX,
    };
    const harness = new AcpxHarness(options);
    try {
      const cwd = path.dirname(stub.binary);
      const first = await harness.turn(request(cwd, "first"));

      expect(
        await harness.caps({ id: "fake-host/lamp-mini-free" }),
      ).toMatchObject({ compact: "server" });
      const compacted = await compactSession(
        compactRuntime(harness),
        first.session!,
      );
      expect(compacted?.session.compacted).toBe(true);
      expect(compacted?.session.id).toBe(first.session!.id);
      expect(compacted?.usage).toBeUndefined();

      const second = await new AcpxHarness(options).turn(
        request(cwd, "second [[text:ALPHA]]", {
          session: compacted!.session,
        }),
      );

      expect(second.stop).toEqual({ kind: "done" });
      expect(second.text).toBe("ALPHA");
      expect(second.session?.id).toBe(first.session!.id);
      expect(second.session?.compacted).toBe(true);

      const records = stub.records();
      const calls = records.map((record) => record.args);
      expect(
        calls.filter(
          (args) => args.includes("sessions") && args.includes("new"),
        ),
      ).toHaveLength(1);
      const resumed = records.filter((record) =>
        record.prompt?.startsWith("second"),
      );
      expect(resumed).toHaveLength(1);
      expect(resumed[0]!.args[resumed[0]!.args.indexOf("-s") + 1]).toBe(
        first.session!.id,
      );
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessSessionCompactionPart3(): void {
  it("runs /compact on the raw route's named session after the prompt verb", async () => {
    const stub = createAcpxStub({ usage: AGENT_USAGE });
    const acpx: AcpxConfig = {
      agent: "agent-c acp",
      raw: true,
      compact: true,
      effort: {
        configId: "effort",
      },
      usage: { cache: true },
    };
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-c",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx,
    });
    try {
      const cwd = path.dirname(stub.binary);
      const first = await harness.turn(request(cwd, "first"));
      const compacted = await harness.compact(first.session!);

      expect(compacted.session.compacted).toBe(true);
      expect(compacted.session.id).toBe(first.session!.id);

      const invocation = stub
        .records()
        .find((record) => record.prompt === "/compact")!.args;
      expect(invocation).not.toContain("--model");
      if (WINDOWS) {
        expect(invocation).not.toContain("prompt");
        expect(invocation.slice(invocation.indexOf("-s"))).toEqual([
          "-s",
          first.session!.id,
          "-f",
          "-",
        ]);
      } else {
        expect(invocation.slice(invocation.indexOf("prompt"))).toEqual([
          "prompt",
          "-s",
          first.session!.id,
          "-f",
          "-",
        ]);
      }
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessSessionCompactionPart4(): void {
  it("treats agent-a's Nothing to compact as a usable session, not a failure", async () => {
    const stub = createAcpxStub({ compact: "nothing" });
    const harness = new AcpxHarness({
      compactVerdict: { noop: "Nothing to compact" },
      retention: "short" as const,
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_A_ACPX,
    });
    try {
      const cwd = path.dirname(stub.binary);
      const first = await harness.turn(request(cwd, "first"));

      const command = await runAcpxCommand(
        runtimeFor(stub, AGENT_A_ACPX),
        AGENT_A_ACPX,
        first.session!,
        "/compact",
      );
      expect(command.summary.errors).toHaveLength(1);
      expect(command.summary.errors[0]?.code).toBe(-32603);
      expect(command.summary.errors[0]?.data?.details).toContain(
        "Nothing to compact",
      );

      const kept = await compactSession(
        compactRuntime(harness),
        first.session!,
      );
      expect(kept?.session).toEqual(first.session!);

      const second = await harness.turn(
        request(cwd, "second [[text:ALPHA]]", { session: kept!.session }),
      );
      expect(second.stop).toEqual({ kind: "done" });
      expect(second.text).toBe("ALPHA");
      expect(second.session?.id).toBe(first.session!.id);
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessSessionCompactionPart5(): void {
  it("contains a failed compaction and keeps the session resumable", async () => {
    const stub = createAcpxStub({ compact: "fail" });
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

      // The kernel's compaction seam contains the adapter failure...
      expect(
        await compactSession(compactRuntime(harness), first.session!),
      ).toBeUndefined();
      // ...and the original session is still resumable.
      const second = await harness.turn(
        request(cwd, "second [[text:ALPHA]]", { session: first.session }),
      );
      expect(second.stop).toEqual({ kind: "done" });
      expect(second.session?.id).toBe(first.session!.id);
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessSessionCompactionPart6(): void {
  it("never sends /compact to an agent without declared support", async () => {
    const stub = createAcpxStub({ usage: AGENT_USAGE });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-c",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_C_ACPX,
      options: { args: ["--approve-all"] },
    });
    try {
      const cwd = path.dirname(stub.binary);
      const first = await harness.turn(
        request(cwd, "first", { model: { id: "vendor/flash-3.8" } }),
      );

      expect(await harness.caps({ id: "vendor/flash-3.8" })).toMatchObject({
        compact: "none",
      });
      await expect(harness.compact(first.session!)).rejects.toThrow(
        /not configured for compaction/,
      );
      expect(
        stub.records().filter((record) => record.prompt === "/compact"),
      ).toEqual([]);
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessSessionCompactionPart7(): void {
  it("sends the configured compact command instead of /compact", async () => {
    const stub = createAcpxStub({ compactCommand: "/compact-now" });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_A_ACPX,
      compactCommand: "/compact-now",
    });
    try {
      const cwd = path.dirname(stub.binary);
      const first = await harness.turn(request(cwd, "first"));
      await harness.compact(first.session!);

      const records = stub.records();
      expect(
        records.filter((record) => record.prompt === "/compact-now"),
      ).not.toEqual([]);
      expect(records.filter((record) => record.prompt === "/compact")).toEqual(
        [],
      );
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessSessionCompactionPart8(): void {
  it("keeps a long turn's cache hot through its last model event and skips once idle", async () => {
    const stub = createAcpxStub({ promptDelayMs: 100 });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_A_ACPX,
    });
    const clock = installFakeClock(Date.parse("2026-11-16T12:00:00.000Z"));
    try {
      const cwd = path.dirname(stub.binary);
      const turnStartedAt = Date.now();
      const pending = harness.turn(request(cwd, "long turn"));
      await stub.waitForReady();
      clock.advance(10 * 60_000);
      const first = await pending;

      expect(first.stop).toEqual({ kind: "done" });
      expect(
        Date.parse(first.session!.lastRequestStartedAt) - turnStartedAt,
      ).toBe(10 * 60_000);
      expect(sessionCacheHot(first.session!, new Date())).toBe(true);

      const compacted = await compactSession(
        compactRuntime(harness),
        first.session!,
      );
      expect(compacted?.session.compacted).toBe(true);
      const compacts = () =>
        stub.records().filter((record) => record.prompt === "/compact");
      expect(compacts()).toHaveLength(1);

      clock.advance(10 * 60_000);
      expect(sessionCacheHot(first.session!, new Date())).toBe(false);
      expect(
        await compactSession(compactRuntime(harness), first.session!),
      ).toBeUndefined();
      expect(compacts()).toHaveLength(1);
    } finally {
      clock.restore();
      stub.cleanup();
    }
  });
}
