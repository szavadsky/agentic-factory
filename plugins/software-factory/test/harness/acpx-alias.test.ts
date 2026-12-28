/** A harness's own model names: resolved once, refused when unknown, run as the concrete model. */

import { describe, expect, it } from "bun:test";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { rawAgentCommand } from "../../src/harness/acpx/command.js";
import type { AcpxConfig } from "../../src/harness/acpx/config.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { makeTmp } from "../helpers/tmp.js";
import { request } from "./acpx-request.js";
import { createAcpxStub } from "./acpx-stub.js";
import type { AcpxStub } from "./acpx-stub-types.js";

const NAMES = { roles: { fast: "host/small", deep: "host/big" } };

function printing(value: unknown): string[] {
  return [
    process.execPath,
    "-e",
    `console.log(${JSON.stringify(JSON.stringify(value))})`,
  ];
}

function setup(known: string[] = printing(NAMES)): {
  stub: AcpxStub;
  harness: AcpxHarness;
  cwd: string;
} {
  const stub = createAcpxStub({
    usage: { totalTokens: 120, inputTokens: 100, outputTokens: 20 },
    models: [
      { id: "host/big", effort: ["high", "low"] },
      { id: "host/small", effort: ["low"] },
    ],
    defaultModel: "host/big",
  });
  const cwd = path.dirname(stub.binary);
  const acpx: AcpxConfig = {
    agent: "agent-b acp",
    raw: true,
    effort: { configId: "effort" },
    usage: { cache: true },
    aliases: {
      prefix: "@",
      args: ["--model", "{model}"],
      known: { command: known, at: "roles" },
    },
  };
  const harness = new AcpxHarness({
    id: "agent-b",
    retention: "short",
    binary: stub.binary,
    sessionDir: cwd,
    acpx,
    retry: { retries: 0 },
  });
  return { stub, harness, cwd };
}

function modelOf(args: readonly string[]): string | undefined {
  const at = args.indexOf("--model");
  return at < 0 ? undefined : args[at + 1];
}

describe("model aliases", () => {
  it("answers a probe with the concrete model's levels and the alias's own effort", async () => {
    const { stub, harness } = setup();
    try {
      expect(await harness.probe({ id: "@deep" })).toEqual({
        listed: true,
        available: ["host/big", "host/small"],
        effort: ["high", "low"],
        modelEffort: "high",
      });
      if (hostOs().platform !== "windows") {
        const started = stub
          .invocations()
          .flat()
          .filter((arg) =>
            arg.endsWith(
              rawAgentCommand(["agent-b", "acp", "--model", "@deep"]),
            ),
          );
        expect(started.length).toBeGreaterThan(0);
      }
      expect(stub.sessionNames()).toEqual([]);
    } finally {
      stub.cleanup();
    }
  });

  it("runs, records and resumes the concrete model, resolving the name once", async () => {
    const { stub, harness, cwd } = setup();
    try {
      await harness.probe({ id: "@deep" });
      const probed = stub.invocations().length;
      const first = await harness.turn(
        request(cwd, "first", { model: { id: "@deep" } }),
      );
      expect(first.stop).toEqual({ kind: "done" });
      expect(first.model).toEqual({ id: "host/big", effort: "high" });
      expect(first.session?.model).toEqual({ id: "host/big", effort: "high" });
      const second = await harness.turn(
        request(cwd, "second", {
          model: { id: "@deep", effort: "low" },
          session: first.session,
        }),
      );
      expect(second.model).toEqual({ id: "host/big", effort: "low" });
      expect(second.session?.id).toBe(first.session!.id);
      const turns = stub.invocations().slice(probed);
      expect(new Set(turns.map(modelOf))).toEqual(new Set(["host/big"]));
    } finally {
      stub.cleanup();
    }
  });

  it("lists the known names for one the harness does not know, and never starts it", async () => {
    const { stub, harness, cwd } = setup();
    try {
      expect(await harness.probe({ id: "@typo" })).toEqual({
        listed: false,
        available: ["@deep", "@fast"],
        effort: null,
      });
      const turn = await harness.turn(
        request(cwd, "work", { model: { id: "@typo" } }),
      );
      expect(turn.stop).toMatchObject({
        kind: "infra",
        details: expect.stringContaining("@deep, @fast"),
      });
      expect(stub.invocations()).toEqual([]);
    } finally {
      stub.cleanup();
    }
  });

  it("fails loudly when the harness cannot list its names", async () => {
    const { stub, harness } = setup(printing({ other: {} }));
    try {
      await expect(harness.probe({ id: "@deep" })).rejects.toThrow(
        /named no model aliases/,
      );
    } finally {
      stub.cleanup();
    }
  });

  it("leaves a concrete model alone", async () => {
    const { stub, harness, cwd } = setup(["no-such-command"]);
    try {
      const turn = await harness.turn(
        request(cwd, "work", { model: { id: "host/small", effort: "low" } }),
      );
      expect(turn.model).toEqual({ id: "host/small", effort: "low" });
    } finally {
      stub.cleanup();
    }
  });
});

describe("agent command", () => {
  it("keeps arguments with spaces and quotes whole", () => {
    expect(
      rawAgentCommand([
        "/opt/tool",
        "acp",
        "--config",
        "/home/a b/it's.yaml",
        "--level=x",
      ]),
    ).toBe(`/opt/tool acp --config "/home/a b/it's.yaml" --level\\=x`);
  });

  it("hands the rendered config file to the agent, also under a path with spaces", async () => {
    const stub = createAcpxStub({
      usage: { totalTokens: 120, inputTokens: 100, outputTokens: 20 },
    });
    const cwd = path.dirname(stub.binary);
    const stateRoot = makeTmp("agent state ");
    try {
      const harness = new AcpxHarness({
        id: "agent-b",
        retention: "short",
        binary: stub.binary,
        sessionDir: cwd,
        stateRoot,
        acpx: {
          agent: "agent-b acp --config {config.settings}",
          raw: true,
          usage: { cache: true },
        },
        config: { settings: { format: "yaml", content: { a: 1 } } },
        options: { args: ["--extra={config.settings}"] },
      });
      const first = await harness.turn(request(cwd, "first"));
      const second = await harness.turn(
        request(cwd, "second", { session: first.session }),
      );
      expect(first.stop).toEqual({ kind: "done" });
      expect(second.session?.id).toBe(first.session!.id);
      const [args = []] = stub.invocations();
      const file = args
        .find((arg) => arg.startsWith("--extra="))!
        .slice("--extra=".length);
      expect(file.startsWith(stateRoot)).toBe(true);
      if (hostOs().platform !== "windows") {
        expect(args[args.indexOf("--agent") + 1]).toBe(
          `agent-b acp --config ${shellQuote(file)}`,
        );
      }
    } finally {
      stub.cleanup();
    }
  });
});
