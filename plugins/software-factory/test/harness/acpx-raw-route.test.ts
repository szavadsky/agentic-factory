import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import type { AcpxConfig } from "../../src/harness/acpx/config.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { acpxRequest } from "./acpx-request.js";
import { createAcpxStub } from "./acpx-stub.js";

/**
 * A run config binds a harness via acpx's built-in route, which resolves
 * against the installed agent and fails on the installed data dir, while the
 * raw `agent-c acp` route runs the installed CLI (probe §0).
 */
const AGENT_C_ACPX: AcpxConfig = {
  agent: "agent-c acp",
  raw: true,
  effort: {
    configId: "effort",
  },
  usage: { cache: true },
};

// The installed agent's ACP result: output and reasoning are separate
// counters and the total sums input+output+reasoning+cache read/write.
const AGENT_C_USAGE = {
  totalTokens: 7220,
  inputTokens: 7163,
  cachedReadTokens: 20,
  cachedWriteTokens: 5,
  outputTokens: 20,
  thoughtTokens: 12,
};

const request = acpxRequest("vendor/mini-flash");
const WINDOWS = hostOs().platform === "windows";

describe("AcpxHarness raw route", () => {
  registerAcpxHarnessRawRoutePart1();
  registerAcpxHarnessRawRoutePart2();
  registerAcpxHarnessRawRoutePart3();
});

async function runsRawAgentSetsEffortRecordsUsagePart1(
  harness: AcpxHarness,
  stub: ReturnType<typeof createAcpxStub>,
) {
  const result = await harness.turn(
    request(path.dirname(stub.binary), "Say [[text:PONG]]", {
      effort: "high",
    }),
  );

  expect(result.stop).toEqual({ kind: "done" });
  expect(result.text).toBe("PONG");
  expect(result.model).toEqual({
    id: "vendor/mini-flash",
    effort: "high",
  });
  expect(result.session?.harness).toBe("agent-c");
  expect(result.session?.id).toMatch(/^agent-c-/);
  expect(result.usage).toEqual({
    in: 7163,
    cacheRead: 20,
    cacheWrite5m: 5,
    cacheWrite1h: 0,
    out: 20,
    reasoningOut: 12,
    costUsd: 0.0032,
  });

  expect(await harness.caps({ id: "vendor/mini-flash" })).toEqual({
    resume: true,
    resumeAcrossModels: true,
    compact: "none",
    subagents: "none",
    structuredOutput: "none",
    usage: { cache: true, cost: true },
  });

  const records = stub.records();
  const calls = records.map((record) => record.args);
  const create = calls.find(
    (args) => args.includes("sessions") && args.includes("new"),
  )!;
  const set = calls.find((args) => args.includes("set"))!;
  const prompt = records.find((record) =>
    record.prompt?.includes("[[text:PONG]]"),
  )!.args;

  return { result, create, set, prompt };
}

async function runsRawAgentSetsEffortRecordsUsagePart2(
  scope: Awaited<ReturnType<typeof runsRawAgentSetsEffortRecordsUsagePart1>>,
) {
  const { create, set, prompt, result } = scope;
  if (WINDOWS) {
    // On Windows the raw agent runs as a positional acpx agent entry from a
    // factory-owned home; there is no --agent flag and no prompt verb.
    for (const args of [create, set, prompt])
      expect(args).not.toContain("--agent");
    const agentName = create[create.indexOf("--model") + 2]!;
    expect(agentName).toMatch(/^factory-raw-/);
    expect(set[set.indexOf("--model") + 2]).toBe(agentName);
    expect(prompt[prompt.indexOf("--model") + 2]).toBe(agentName);
    expect(create.indexOf(agentName)).toBeLessThan(create.indexOf("sessions"));
    expect(set.indexOf(agentName)).toBeLessThan(set.indexOf("set"));
    expect(prompt.indexOf(agentName)).toBeLessThan(prompt.indexOf("-s"));
    expect(set.slice(set.indexOf("set"))).toEqual(["set", "effort", "high"]);
    expect(set.slice(set.indexOf("-s"))).toEqual([
      "-s",
      result.session!.id,
      "set",
      "effort",
      "high",
    ]);
    expect(set[set.indexOf("--model") + 1]).toBe("vendor/mini-flash");
    expect(set.indexOf("--model")).toBeLessThan(set.indexOf("-s"));
    expect(prompt[prompt.indexOf("--model") + 1]).toBe("vendor/mini-flash");
    expect(prompt.indexOf("--model")).toBeLessThan(prompt.indexOf("-s"));
    expect(prompt.slice(prompt.indexOf("-s"))).toEqual([
      "-s",
      result.session!.id,
      "-f",
      "-",
    ]);
    return;
  }
  for (const [args, verb] of [
    [create, "sessions"],
    [set, "set"],
    [prompt, "prompt"],
  ] as const) {
    // The flag route has no positional agent: `--agent` is global and must
    // precede the subcommand.
    expect(args[args.indexOf("--agent") + 1]).toMatch(/(^|\/)agent-c acp$/);
    expect(args.indexOf("--agent")).toBeLessThan(args.indexOf(verb));
  }
  expect(set.slice(set.indexOf("set"))).toEqual([
    "set",
    "-s",
    result.session!.id,
    "effort",
    "high",
  ]);
  // The set carries the model the prompt would: acpx resolves agent options
  // only in a model context, and the flag route has no agent arg to hang it on.
  expect(set[set.indexOf("--model") + 1]).toBe("vendor/mini-flash");
  expect(set.indexOf("--model")).toBeLessThan(set.indexOf("set"));
  expect(set.indexOf("--model")).toBeLessThan(set.indexOf("--agent"));
  expect(prompt[prompt.indexOf("--model") + 1]).toBe("vendor/mini-flash");
  expect(prompt.indexOf("--model")).toBeLessThan(prompt.indexOf("prompt"));
  expect(prompt.slice(prompt.indexOf("prompt"))).toEqual([
    "prompt",
    "-s",
    result.session!.id,
    "-f",
    "-",
  ]);
}

function registerAcpxHarnessRawRoutePart1(): void {
  it("runs the raw agent, sets effort and records the usage_update cost", async () => {
    const stub = createAcpxStub({
      usage: AGENT_C_USAGE,
      cost: { amount: 0.0032, currency: "USD" },
    });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-c",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_C_ACPX,
    });
    try {
      const scope1 = await runsRawAgentSetsEffortRecordsUsagePart1(
        harness,
        stub,
      );
      await runsRawAgentSetsEffortRecordsUsagePart2(scope1);
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessRawRoutePart2(): void {
  it("resumes the session without reporting the cumulative cost again", async () => {
    const stub = createAcpxStub({
      usage: AGENT_C_USAGE,
      cost: { amount: 0.004, currency: "USD" },
    });
    const options = {
      retention: "short" as const,
      id: "agent-c",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_C_ACPX,
    };
    try {
      const cwd = path.dirname(stub.binary);
      const first = await new AcpxHarness(options).turn(
        request(cwd, "first [[text:PONG]]"),
      );
      const second = await new AcpxHarness(options).turn(
        request(cwd, "second [[text:ALPHA]]", { session: first.session }),
      );

      expect(first.usage.costUsd).toBe(0.004);
      expect(second.stop).toEqual({ kind: "done" });
      expect(second.text).toBe("ALPHA");
      expect(second.session?.id).toBe(first.session!.id);
      // `usage_update.cost` is session-cumulative: reusing it on a resumed
      // turn would count the first turn again.
      expect(second.usage.costUsd).toBeUndefined();
      expect(second.usage).toMatchObject({
        in: 7163,
        cacheWrite5m: 5,
        out: 20,
        reasoningOut: 12,
      });

      const records = stub.records();
      const calls = records.map((record) => record.args);
      expect(
        calls.filter(
          (args) => args.includes("sessions") && args.includes("new"),
        ),
      ).toHaveLength(1);
      const prompt = records.filter((record) =>
        record.prompt?.startsWith("second"),
      );
      expect(prompt).toHaveLength(1);
      if (WINDOWS) {
        expect(prompt[0]!.args.slice(prompt[0]!.args.indexOf("-s"))).toEqual([
          "-s",
          first.session!.id,
          "-f",
          "-",
        ]);
      } else {
        expect(
          prompt[0]!.args.slice(prompt[0]!.args.indexOf("prompt")),
        ).toEqual(["prompt", "-s", first.session!.id, "-f", "-"]);
      }
    } finally {
      stub.cleanup();
    }
  });
}

function registerAcpxHarnessRawRoutePart3(): void {
  it("leaves cost unknown when the reported currency is not USD", async () => {
    const stub = createAcpxStub({
      usage: AGENT_C_USAGE,
      cost: { amount: 5, currency: "EUR" },
    });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "agent-c",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: AGENT_C_ACPX,
    });
    try {
      const result = await harness.turn(
        request(path.dirname(stub.binary), "Say [[text:PONG]]"),
      );
      expect(result.stop).toEqual({ kind: "done" });
      expect(result.usage.costUsd).toBeUndefined();
      expect(result.usage.in).toBe(7163);
      expect(result.usage.out).toBe(20);
      expect(result.usage.reasoningOut).toBe(12);
    } finally {
      stub.cleanup();
    }
  });
}

it.skipIf(!WINDOWS)(
  "refuses a factory-raw agent missing from the user's acpx config",
  () => {
    const stub = createAcpxStub();
    try {
      const emptyHome = path.join(path.dirname(stub.binary), "empty-home");
      fs.mkdirSync(emptyHome, { recursive: true });
      const result = spawnSync(stub.binary, ["factory-raw-missing"], {
        encoding: "utf8",
        env: { ...process.env, USERPROFILE: emptyHome },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("factory-raw-missing");
    } finally {
      stub.cleanup();
    }
  },
);
