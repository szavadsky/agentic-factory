import { describe, expect, it } from "bun:test";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import type { AcpxConfig } from "../../src/harness/acpx/config.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import type { Stop } from "../../src/harness/types.js";
import { request } from "./acpx-request.js";
import { createAcpxStub } from "./acpx-stub.js";

const AGENT_C_BIN = "/opt/agent-c-test/bin/agent-c";
const WINDOWS = hostOs().platform === "windows";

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

const AGENT_C_OPTIONS = { args: ["--approve-all"] };

const agentCAcpx = (agent: string): AcpxConfig => ({
  agent,
  raw: true,
  effort: {
    configId: "thought_level",
    modelBases: { "vendor/flash-3.8": ["low", "medium", "high"] },
  },
  usage: { cache: true },
});

async function runsAgentCThroughAcpxSRawAgentRoutePart1(
  stub: ReturnType<typeof createAcpxStub>,
  harness: AcpxHarness,
) {
  const cwd = path.dirname(stub.binary);
  const result = await harness.turn(
    request(cwd, "Say [[text:PONG]]", {
      model: { id: "vendor/flash-3.8-high" },
    }),
  );

  expect(result.stop).toEqual({ kind: "done" });
  expect(result.text).toBe("PONG");
  // The alias's model id is recorded; only acpx's --model gets the base id.
  expect(result.model).toEqual({
    id: "vendor/flash-3.8-high",
    effort: "high",
  });
  expect(result.usage).toEqual({
    in: 8783,
    cacheRead: 0,
    cacheWrite5m: 21,
    cacheWrite1h: 0,
    out: 2,
    reasoningOut: 77,
  });
  expect(result.usage.costUsd).toBeUndefined();

  const records = stub.records();
  const calls = records.map((record) => record.args);
  const create = calls.find(
    (args) => args.includes("sessions") && args.includes("new"),
  )!;
  const set = calls.find((args) => args.includes("set"))!;
  const prompt = records.find((record) =>
    record.prompt?.includes("[[text:PONG]]"),
  )!.args;

  // The raw ACP agent is the resolved executable; it needs approve-all or
  // every shell command is denied.
  if (WINDOWS) {
    for (const args of [create, set, prompt]) {
      expect(args).not.toContain("--agent");
    }
    expect(create.indexOf("--approve-all")).toBeLessThan(
      create.indexOf("sessions"),
    );
    expect(set.indexOf("--approve-all")).toBeLessThan(set.indexOf("set"));
    expect(prompt.indexOf("--approve-all")).toBeLessThan(prompt.indexOf("-s"));
  } else {
    for (const args of [create, set, prompt]) {
      expect(args[args.indexOf("--agent") + 1]).toBe(`${AGENT_C_BIN} acp`);
    }
    expect(create.indexOf("--approve-all")).toBeLessThan(
      create.indexOf("sessions"),
    );
    expect(set.indexOf("--approve-all")).toBeLessThan(set.indexOf("set"));
    expect(prompt.indexOf("--approve-all")).toBeLessThan(
      prompt.indexOf("prompt"),
    );
  }

  expect(create).toContain("--name");
  expect(create).toContain(result.session!.id);

  return { result, set, prompt };
}

async function runsAgentCThroughAcpxSRawAgentRoutePart2(
  scope: Awaited<ReturnType<typeof runsAgentCThroughAcpxSRawAgentRoutePart1>>,
) {
  const { set, result, prompt } = scope;
  if (WINDOWS) {
    expect(set.slice(set.indexOf("set"))).toEqual([
      "set",
      "thought_level",
      "high",
    ]);
    expect(prompt[prompt.indexOf("--model") + 1]).toBe("vendor/flash-3.8");
    expect(prompt.indexOf("--model")).toBeLessThan(prompt.indexOf("-s"));
    expect(prompt.slice(prompt.indexOf("-s"))).toEqual([
      "-s",
      result.session!.id,
      "-f",
      "-",
    ]);
    return;
  }
  expect(set.slice(set.indexOf("set"))).toEqual([
    "set",
    "-s",
    result.session!.id,
    "thought_level",
    "high",
  ]);
  expect(prompt[prompt.indexOf("--model") + 1]).toBe("vendor/flash-3.8");
  // The flag route has no positional agent, so --model and --agent are
  // global flags; both must precede the prompt verb.
  expect(prompt.indexOf("--model")).toBeLessThan(prompt.indexOf("prompt"));
  expect(prompt.indexOf("--agent")).toBeLessThan(prompt.indexOf("prompt"));
  expect(prompt.slice(prompt.indexOf("prompt"))).toEqual([
    "prompt",
    "-s",
    result.session!.id,
    "-f",
    "-",
  ]);
}

function registerAcpxHarnessPart15(): void {
  it("runs agent-c through acpx's raw agent route and splits the effort suffix", async () => {
    const stub = createAcpxStub({
      usage: {
        totalTokens: 8883,
        inputTokens: 8783,
        cachedReadTokens: 0,
        cachedWriteTokens: 21,
        outputTokens: 79,
        thoughtTokens: 77,
      },
    });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-c",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: agentCAcpx(`${AGENT_C_BIN} acp`),
      options: AGENT_C_OPTIONS,
    });
    try {
      const scope1 = await runsAgentCThroughAcpxSRawAgentRoutePart1(
        stub,
        harness,
      );
      await runsAgentCThroughAcpxSRawAgentRoutePart2(scope1);
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessPart16(): void {
  it("resumes an agent-c session from a second process without creating a new one", async () => {
    const stub = createAcpxStub({
      usage: { totalTokens: 10, inputTokens: 5, outputTokens: 5 },
    });
    const options = {
      retention: "short" as const,
      id: "agent-c",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: agentCAcpx(`${AGENT_C_BIN} acp`),
      options: AGENT_C_OPTIONS,
    };
    try {
      const cwd = path.dirname(stub.binary);
      const first = await new AcpxHarness(options).turn(
        request(cwd, "first", { model: { id: "vendor/flash-3.8-high" } }),
      );
      const second = await new AcpxHarness(options).turn(
        request(cwd, "second [[text:ALPHA]]", {
          model: { id: "vendor/flash-3.8-high" },
          session: first.session,
        }),
      );

      expect(second.stop).toEqual({ kind: "done" });
      expect(second.text).toBe("ALPHA");
      expect(second.session?.id).toBe(first.session!.id);
      expect(second.model).toEqual({
        id: "vendor/flash-3.8-high",
        effort: "high",
      });

      const records = stub.records();
      const calls = records.map((record) => record.args);
      expect(
        calls.filter(
          (args) => args.includes("sessions") && args.includes("new"),
        ),
      ).toHaveLength(1);
      const resume = records.filter((record) =>
        record.prompt?.startsWith("second"),
      );
      expect(resume).toHaveLength(1);
      if (WINDOWS) {
        expect(resume[0]!.args.slice(resume[0]!.args.indexOf("-s"))).toEqual([
          "-s",
          first.session!.id,
          "-f",
          "-",
        ]);
      } else {
        expect(
          resume[0]!.args.slice(resume[0]!.args.indexOf("prompt")),
        ).toEqual(["prompt", "-s", first.session!.id, "-f", "-"]);
      }
      expect(resume[0]!.args[resume[0]!.args.indexOf("--cwd") + 1]).toBe(cwd);
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessPart17(): void {
  it("keeps an agent-c model id whose effort word is part of the name", async () => {
    const stub = createAcpxStub({
      usage: { totalTokens: 10, inputTokens: 5, outputTokens: 5 },
    });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-c",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: agentCAcpx(`${AGENT_C_BIN} acp`),
      options: AGENT_C_OPTIONS,
    });
    try {
      const result = await harness.turn(
        request(path.dirname(stub.binary), "Say [[text:PONG]]", {
          model: { id: "gpt-oss-120b-medium" },
        }),
      );

      expect(result.stop).toEqual({ kind: "done" });
      expect(result.model).toEqual({ id: "gpt-oss-120b-medium" });
      const calls = stub.invocations();
      expect(calls.some((args) => args.includes("set"))).toBe(false);
      const prompt = calls.at(-1)!;
      expect(prompt[prompt.indexOf("--model") + 1]).toBe("gpt-oss-120b-medium");
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessPart18(): void {
  it("advertises agent-c's static caps without inventing live effort levels", async () => {
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-c",
      binary: "/nonexistent/agent-c",
      sessionDir: path.dirname("/nonexistent/agent-c"),
      acpx: agentCAcpx("/nonexistent/agent-c acp"),
      options: AGENT_C_OPTIONS,
    });
    expect(await harness.caps({ id: "vendor/flash-3.8-high" })).toEqual({
      resume: true,
      resumeAcrossModels: true,
      compact: "none",
      subagents: "none",
      structuredOutput: "none",
      usage: { cache: true, cost: true },
    });
  });
}

function registerAcpxHarnessPart19(): void {
  it("takes the turn config from opaque when the kernel passes one", async () => {
    const stub = createAcpxStub({
      usage: { totalTokens: 10, inputTokens: 5, outputTokens: 5 },
    });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_A_ACPX,
    });
    try {
      const cwd = path.dirname(stub.binary);
      const result = await harness.turn(
        request(cwd, "Say [[text:PONG]]", {
          effort: "high",
          opaque: {
            ...AGENT_B_ACPX,
            effort: { configId: "reasoning_effort" },
          } satisfies AcpxConfig,
        }),
      );
      expect(result.stop).toEqual({ kind: "done" });
      // The opaque wins over the instance config: agent-b ran.
      const prompt = stub
        .records()
        .find((record) => record.prompt?.includes("[[text:PONG]]"))!.args;
      expect(prompt).toContain("agent-b");
      expect(prompt).not.toContain("agent-a");
      const set = stub.invocations().find((args) => args.includes("set"))!;
      expect(set.slice(set.indexOf("set"))).toEqual([
        "set",
        "reasoning_effort",
        "high",
      ]);
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessPart20(): void {
  it("runs a new agent from config with no code", async () => {
    const stub = createAcpxStub({
      usage: { totalTokens: 10, inputTokens: 5, outputTokens: 5 },
    });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "nova",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: {
        agent: "nova",
        effort: { configId: "nova_level" },
        usage: { cache: false },
      },
    });
    try {
      const cwd = path.dirname(stub.binary);
      const result = await harness.turn(
        request(cwd, "Say [[text:PONG]]", { effort: "high" }),
      );
      expect(result.stop).toEqual({ kind: "done" });
      expect(result.text).toBe("PONG");
      expect(result.session?.harness).toBe("nova");
      expect(result.session?.id).toMatch(/^nova-/);
      const prompt = stub
        .records()
        .find((record) => record.prompt?.includes("[[text:PONG]]"))!.args;
      expect(prompt[prompt.indexOf("--model") + 1]).toBe(
        "fake-host/lamp-mini-free",
      );
      expect(prompt.indexOf("--model")).toBeLessThan(prompt.indexOf("nova"));
      const set = stub.invocations().find((args) => args.includes("set"))!;
      expect(set.slice(set.indexOf("set"))).toEqual([
        "set",
        "nova_level",
        "high",
      ]);
      expect(await harness.caps({ id: "nova-model" })).toMatchObject({
        usage: { cache: false, cost: true },
      });
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessPart21(): void {
  it("maps NO_SESSION, a bad model, provider quota and a bare exit to scrubbed stops", async () => {
    const cases = [
      {
        mode: "no_session",
        stop: (stop: any) =>
          stop.kind === "infra" &&
          stop.cause === "crash" &&
          /No acpx session found/.test(stop.details),
      },
      {
        mode: "bad_model",
        stop: (stop: any) =>
          stop.kind === "infra" &&
          stop.cause === "auth" &&
          /did not advertise/.test(stop.details) &&
          !stop.details.includes("sk-abcdefghijklmnop") &&
          stop.details.includes("[redacted]"),
      },
      {
        mode: "quota",
        stop: (stop: any) => stop.kind === "infra" && stop.cause === "quota",
      },
      {
        mode: "bare",
        stop: (stop: any) =>
          stop.kind === "infra" &&
          stop.cause === "crash" &&
          /boom/.test(stop.details) &&
          stop.details.includes("[redacted]") &&
          !stop.details.includes("supersecretvalue"),
      },
    ];

    for (const testCase of cases) {
      const stub = createAcpxStub();
      const harness = new AcpxHarness({
        retention: "short",
        id: "agent-a",
        binary: stub.binary,
        sessionDir: path.dirname(stub.binary),
        acpx: AGENT_A_ACPX,
        // A quota stop is final; zero backoff keeps retries free when one applies.
        retry: { baseDelayMs: 0, maxDelayMs: 0 },
      });
      try {
        const deadStops: Stop[] = [];
        const result = await harness.turn(
          request(path.dirname(stub.binary), `[[mode:${testCase.mode}]]`, {
            pool: {
              live: () => true,
              dead: (stop: Stop) => deadStops.push(stop),
            },
          }),
        );
        expect(testCase.stop(result.stop)).toBe(true);
        // The adapter forwards the pool, so a quota stop latches it once.
        if (testCase.mode === "quota") {
          expect(deadStops).toHaveLength(1);
          expect(deadStops[0]?.kind).toBe("infra");
        } else {
          expect(deadStops).toEqual([]);
        }
      } finally {
        stub.cleanup();
      }
    }
  });
}

describe("AcpxHarness", () => {
  registerAcpxHarnessPart15();

  registerAcpxHarnessPart16();

  registerAcpxHarnessPart17();

  registerAcpxHarnessPart18();

  registerAcpxHarnessPart19();

  registerAcpxHarnessPart20();

  registerAcpxHarnessPart21();
});
