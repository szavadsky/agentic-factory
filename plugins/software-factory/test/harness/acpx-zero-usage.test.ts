import { describe, expect, it, setDefaultTimeout } from "bun:test";
import path from "node:path";
import type { AcpxConfig } from "../../src/harness/acpx/config.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { isRetryableInfra } from "../../src/harness/fallback.js";
import { countOutcomeRepairs } from "../../src/harness/usage.js";
import { acpxRequest } from "./acpx-request.js";
import { createAcpxStub } from "./acpx-stub.js";

// Zero backoff keeps the retries (same attempts) with no wait at all.
const FAST_RETRY = { baseDelayMs: 0, maxDelayMs: 0 };

const AGENT_B_ACPX: AcpxConfig = {
  agent: "agent-b",
  effort: { configId: "reasoning_effort" },
  usage: { cache: true },
};

const AGENT_A_ACPX: AcpxConfig = {
  agent: "agent-a",
  effort: { configId: "thought_level" },
  usage: { cache: true, command: "/session" },
};

// Windows starts each stub process in about a second, so the
// fallback-chain turns can exceed the shared 20 s default.
if (process.platform === "win32") setDefaultTimeout(60_000);

const request = acpxRequest("fake-host/primary");

async function test3BothShapesNextFallbackModelRunsNoPart1() {
  const fakeStub = createAcpxStub({
    modelBehaviors: {
      "fake-host/primary": {
        sessionInfoError: {
          httpStatusCode: 503,
          message: "Reconnecting... 5/5",
          additionalDetails:
            "exceeded retry limit, last status: 503 Service Unavailable",
          willRetry: true,
        },
        reply: "exceeded retry limit, last status: 503 Service Unavailable",
      },
      "fake-host/fallback": {
        reply: "delivered by fallback",
        usage: { totalTokens: 100, inputTokens: 90, outputTokens: 10 },
      },
    },
  });
  const fakeHarness = new AcpxHarness({
    retention: "short",
    id: "agent-b",
    binary: fakeStub.binary,
    sessionDir: path.dirname(fakeStub.binary),
    acpx: AGENT_B_ACPX,
    retry: { retries: 0 },
  });

  return { fakeStub, fakeHarness };
}

async function test3BothShapesNextFallbackModelRunsNoPart2(
  scope: Awaited<
    ReturnType<typeof test3BothShapesNextFallbackModelRunsNoPart1>
  >,
) {
  const { fakeStub, fakeHarness } = scope;
  try {
    const cwd = path.dirname(fakeStub.binary);
    const result = await fakeHarness.turn({
      ...request(cwd, "task prompt"),
      model: { id: "fake-host/primary" },
      fallbacks: [{ id: "fake-host/fallback" }],
    });

    expect(result.stop).toEqual({ kind: "done" });
    expect(result.model.id).toBe("fake-host/fallback");
    expect(result.text).toBe("delivered by fallback");
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts?.[0]?.stop).toEqual({
      kind: "infra",
      cause: "rate",
      details: expect.stringContaining("503 Service Unavailable"),
    });
    expect(result.attempts?.[1]?.stop).toEqual({ kind: "done" });
    expect(countOutcomeRepairs(result.attempts ?? [])).toBe(0);
  } finally {
    fakeStub.cleanup();
  }

  // 3b: agent-a shape hops to fallback
  const piStub = createAcpxStub({
    modelBehaviors: {
      "fake-host/primary": {
        sessionUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reply: "",
      },
      "fake-host/fallback": {
        sessionUsage: { input: 150, output: 20, cacheRead: 5, cacheWrite: 2 },
        reply: "delivered by agent fallback",
      },
    },
  });
  const piHarness = new AcpxHarness({
    retention: "short",
    id: "agent-a",
    binary: piStub.binary,
    sessionDir: path.dirname(piStub.binary),
    acpx: AGENT_A_ACPX,
    retry: { retries: 0 },
  });

  return { ...scope, piStub, piHarness };
}

async function test3BothShapesNextFallbackModelRunsNoPart3(
  scope: Awaited<
    ReturnType<typeof test3BothShapesNextFallbackModelRunsNoPart2>
  >,
) {
  const { piStub, piHarness } = scope;
  try {
    const cwd = path.dirname(piStub.binary);
    const result = await piHarness.turn({
      ...request(cwd, "task prompt"),
      model: { id: "fake-host/primary" },
      fallbacks: [{ id: "fake-host/fallback" }],
    });

    expect(result.stop).toEqual({ kind: "done" });
    expect(result.model.id).toBe("fake-host/fallback");
    expect(result.text).toBe("delivered by agent fallback");
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts?.[0]?.stop).toEqual({
      kind: "infra",
      cause: "rate",
      details: expect.stringMatching(/zero.*usage/i),
    });
    expect(result.attempts?.[1]?.stop).toEqual({ kind: "done" });
    expect(countOutcomeRepairs(result.attempts ?? [])).toBe(0);
  } finally {
    piStub.cleanup();
  }
}

function acpxZeroUsageClassificationPart1() {
  it("(1) agent-b shape (end_turn, 429 text, no usage frame) yields infra: quota with details carrying 429 text", async () => {
    const errorText =
      "exceeded retry limit, last status: 429 Too Many Requests";
    const stub = createAcpxStub({
      sessionInfoError: {
        httpStatusCode: 429,
        message: "Reconnecting... 5/5",
        additionalDetails: errorText,
        willRetry: true,
      },
    });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-b",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_B_ACPX,
      retry: FAST_RETRY,
    });
    try {
      const cwd = path.dirname(stub.binary);
      const result = await harness.turn(
        request(cwd, `Say [[text:${errorText}]]`),
      );

      expect(result.stop).toEqual({
        kind: "infra",
        cause: "quota",
        details: expect.stringContaining(errorText),
      });
      expect(isRetryableInfra(result.stop)).toBe(true);
    } finally {
      stub.cleanup();
    }
  });
}

function acpxZeroUsageClassificationPart2() {
  it("(2) agent-a shape (end_turn, no text, usage command reports zero tokens) yields infra: rate that fallback chain retries", async () => {
    const stub = createAcpxStub({
      sessionUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_A_ACPX,
      retry: FAST_RETRY,
    });
    try {
      const cwd = path.dirname(stub.binary);
      const result = await harness.turn(request(cwd, "Say [[text:]]"));

      expect(result.stop.kind).toBe("infra");
      expect(result.stop).toEqual({
        kind: "infra",
        cause: "rate",
        details: expect.stringMatching(/zero.*usage/i),
      });
      expect(isRetryableInfra(result.stop)).toBe(true);
    } finally {
      stub.cleanup();
    }
  });

  it("(3) in both shapes the next fallback model runs and no outcome-repair turn is spent", async () => {
    const scope1 = await test3BothShapesNextFallbackModelRunsNoPart1();
    const scope2 = await test3BothShapesNextFallbackModelRunsNoPart2(scope1);
    await test3BothShapesNextFallbackModelRunsNoPart3(scope2);
  });
}

function acpxZeroUsageClassificationPart3() {
  it("(4a) done stays done for completed turn with measured nonzero usage whose text mentions 429", async () => {
    const stub = createAcpxStub({
      usage: {
        totalTokens: 110,
        inputTokens: 100,
        outputTokens: 10,
      },
    });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-b",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_B_ACPX,
      retry: FAST_RETRY,
    });
    try {
      const cwd = path.dirname(stub.binary);
      const result = await harness.turn(
        request(
          cwd,
          "Say [[text:Got HTTP 429 from remote API during analysis, but recovered.]]",
        ),
      );

      expect(result.stop).toEqual({ kind: "done" });
      expect(result.text).toContain("429");
      expect(result.usage.in).toBe(100);
      expect(result.usage.out).toBe(10);
    } finally {
      stub.cleanup();
    }
  });
}

function acpxZeroUsageClassificationPart4() {
  it("(4b) done stays done for resumed agent-a turn whose usage is unknown (no baseline)", async () => {
    const stub = createAcpxStub({
      sessionUsage: { input: 100, output: 10, cacheRead: 5, cacheWrite: 2 },
    });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_A_ACPX,
      retry: FAST_RETRY,
    });
    try {
      const cwd = path.dirname(stub.binary);
      const first = await harness.turn(request(cwd, "first [[text:ONE]]"));
      expect(first.stop).toEqual({ kind: "done" });
      expect(first.session).toBeDefined();
      if (!first.session) throw new Error("session missing");

      const withoutBaseline = { ...first.session };
      delete withoutBaseline.cumulativeUsage;

      const resumed = await harness.turn(
        request(cwd, "second [[text:TWO]]", { session: withoutBaseline }),
      );

      expect(resumed.stop).toEqual({ kind: "done" });
      expect(resumed.text).toBe("TWO");
      expect(resumed.usage.in).toBe(0);
      expect(resumed.usage.out).toBe(0);
    } finally {
      stub.cleanup();
    }
  });
}

function acpxZeroUsageClassificationPart5() {
  it("(4c) done stays done for an agent with no usage config (agent with no usage config)", async () => {
    const stub = createAcpxStub();
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-plain",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: { agent: "agent-plain" },
      options: { args: ["--approve-all"] },
      retry: FAST_RETRY,
    });
    try {
      const cwd = path.dirname(stub.binary);
      const result = await harness.turn(request(cwd, "Say [[text:PONG]]"));

      expect(result.stop).toEqual({ kind: "done" });
      expect(result.text).toBe("PONG");
    } finally {
      stub.cleanup();
    }
  });
}

function acpxZeroUsageClassificationPart6() {
  it("agent-b willRetry: true reconnect frames on a turn that later recovers are not errors", async () => {
    const stub = createAcpxStub({
      sessionInfoError: {
        httpStatusCode: 429,
        message: "Reconnecting... 1/5",
        additionalDetails:
          "exceeded retry limit, last status: 429 Too Many Requests",
        willRetry: true,
      },
      usage: {
        totalTokens: 105,
        inputTokens: 100,
        outputTokens: 5,
      },
    });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-b",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_B_ACPX,
      retry: FAST_RETRY,
    });
    try {
      const cwd = path.dirname(stub.binary);
      const result = await harness.turn(request(cwd, "Say [[text:RECOVERED]]"));

      expect(result.stop).toEqual({ kind: "done" });
      expect(result.text).toBe("RECOVERED");
      expect(result.usage.in).toBe(100);
      expect(result.usage.out).toBe(5);
    } finally {
      stub.cleanup();
    }
  });
}

function acpxZeroUsageClassificationPart7() {
  it("yields infra: quota from adapter error metadata when agent text carries no error pattern", async () => {
    const stub = createAcpxStub({
      sessionInfoError: {
        httpStatusCode: 429,
        message: "Reconnecting... 5/5",
        additionalDetails:
          "exceeded retry limit, last status: 429 Too Many Requests",
        willRetry: true,
      },
      modelBehaviors: {
        "fake-host/primary": {
          reply: "task output with no error mention",
        },
      },
    });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-b",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_B_ACPX,
      retry: FAST_RETRY,
    });
    try {
      const cwd = path.dirname(stub.binary);
      const result = await harness.turn(request(cwd, "task prompt"));

      expect(result.stop).toEqual({
        kind: "infra",
        cause: "quota",
        details: expect.stringContaining("429 Too Many Requests"),
      });
      expect(isRetryableInfra(result.stop)).toBe(true);
    } finally {
      stub.cleanup();
    }
  });
}

describe("acpx-zero-usage classification", () => {
  acpxZeroUsageClassificationPart1();

  acpxZeroUsageClassificationPart2();

  acpxZeroUsageClassificationPart3();

  acpxZeroUsageClassificationPart4();

  acpxZeroUsageClassificationPart5();

  acpxZeroUsageClassificationPart6();

  acpxZeroUsageClassificationPart7();
});
