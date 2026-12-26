import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import type { AcpxRunConfig } from "../../src/harness/acpx/config.js";
import { AcpxTranscriptParser } from "../../src/harness/acpx/transcript.js";
import { runPromptProcess } from "../../src/harness/acpx/turn/process.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";
import { runAcpxTurn } from "../../src/harness/acpx/turn.js";
import { makeTmp } from "../helpers/tmp.js";
import { request } from "./acpx-request.js";

/**
 * A stand-in for acpx launched through the running Bun (`process.execPath`),
 * because Windows cannot spawn a shebang `.js` stub. It answers the setup and
 * prompt commands the adapter sends and records the argv and stdin prompt of
 * every invocation, so the test sees what the child actually received.
 */
const WINDOWS = hostOs().platform === "windows";

const CANARY = String.raw`
import fs from "node:fs";

const recordPath = process.argv[2];
const args = process.argv.slice(3);
const flag = (names) => {
  for (const name of names) {
    const index = args.indexOf(name);
    if (index >= 0) return args[index + 1];
  }
  return undefined;
};
const promptFile = flag(["-f", "--file"]);
const prompt = promptFile === "-" ? fs.readFileSync(0, "utf8") : undefined;
fs.appendFileSync(recordPath, JSON.stringify({ args, prompt }) + "\n");

const emit = (frame) => fs.writeSync(1, JSON.stringify(frame) + "\n");
if (args.includes("sessions") && args.includes("new")) {
  emit({ action: "session_ensured", acpxRecordId: "rec", acpxSessionId: "sess" });
  process.exit(0);
}

const name = flag(["-s", "--session"]) ?? "default";
const sessionId = "sess-" + name;
emit({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId, cwd: process.cwd() } });
emit({ jsonrpc: "2.0", id: 1, result: { sessionId } });
emit({ jsonrpc: "2.0", id: 7, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: prompt ?? "" }] } });
const marker = /\[\[text:([^\]]*)\]\]/.exec(prompt ?? "");
emit({
  jsonrpc: "2.0",
  method: "session/update",
  params: {
    sessionId,
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: marker ? marker[1] : "PONG" },
    },
  },
});
emit({ jsonrpc: "2.0", id: 7, result: { stopReason: "end_turn" } });
process.exit(0);
`;

interface CanaryRecord {
  args: string[];
  prompt?: string;
}

function canary(
  dir: string,
  config: AcpxRunConfig,
): { runtime: AcpxRuntime; records: () => CanaryRecord[] } {
  const script = path.join(dir, "acpx-canary.mjs");
  const recordPath = path.join(dir, "canary.ndjson");
  fs.writeFileSync(script, CANARY);
  const runtime: AcpxRuntime = {
    id: "acpx-canary",
    command: { binary: process.execPath, prefix: [script, recordPath] },
    acpx: config,
    retention: "short",
    sessionDir: dir,
  };
  return {
    runtime,
    records: () => {
      if (!fs.existsSync(recordPath)) return [];
      return fs
        .readFileSync(recordPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as CanaryRecord);
    },
  };
}

/** The one invocation that read a prompt on stdin. */
function promptRecord(records: CanaryRecord[]): CanaryRecord {
  const record = records.find((entry) => entry.prompt !== undefined);
  if (!record) throw new Error("no prompt invocation reached the canary");
  return record;
}

/** The one invocation whose argv satisfies `when`. */
function invocation(
  records: CanaryRecord[],
  when: (args: string[]) => boolean,
): CanaryRecord {
  const record = records.find((entry) => when(entry.args));
  if (!record) throw new Error("no matching canary invocation");
  return record;
}

describe("acpx prompt travels on stdin", () => {
  it("pins `-f -` and keeps the prompt off the positional route's argv", async () => {
    const dir = makeTmp("acpx-prompt-stdin-pos-");
    const { runtime, records } = canary(dir, {
      agent: "agent-a",
      effort: { configId: "thought_level" },
    });
    const prompt = "Say [[text:POSITIONAL]] and keep the prompt text off argv";

    const result = await runAcpxTurn(
      runtime,
      request(dir, prompt, { effort: "high" }),
      {
        id: "fake-model",
      },
    );

    expect(result.stop).toEqual({ kind: "done" });
    expect(result.text).toBe("POSITIONAL");
    const record = promptRecord(records());
    expect(record.prompt).toBe(prompt);
    expect(record.args.slice(-2)).toEqual(["-f", "-"]);
    expect(record.args).toContain("agent-a");
    expect(record.args.some((arg) => arg.includes("POSITIONAL"))).toBe(false);
    const set = invocation(records(), (args) => args.includes("set"));
    expect(set.args[set.args.indexOf("--model") + 1]).toBe("fake-model");
    expect(set.args.indexOf("--model")).toBeLessThan(
      set.args.indexOf("agent-a"),
    );
    expect(set.args.indexOf("--model")).toBeLessThan(set.args.indexOf("set"));
    const create = invocation(
      records(),
      (args) => args.includes("sessions") && args.includes("new"),
    );
    expect(create.args[create.args.indexOf("--model") + 1]).toBe("fake-model");
    expect(create.args.indexOf("--model")).toBeLessThan(
      create.args.indexOf("agent-a"),
    );
  });

  it("pins `-f -` and keeps the prompt off the raw route's argv", async () => {
    const dir = makeTmp("acpx-prompt-stdin-raw-");
    const { runtime, records } = canary(dir, {
      agent: "agent-a acp",
      raw: true,
      effort: { configId: "thought_level" },
    });
    const prompt = "Say [[text:RAW]] and keep the prompt text off argv";

    const result = await runAcpxTurn(
      runtime,
      request(dir, prompt, { effort: "high" }),
      {
        id: "fake-model",
      },
    );

    expect(result.stop).toEqual({ kind: "done" });
    expect(result.text).toBe("RAW");
    const record = promptRecord(records());
    expect(record.prompt).toBe(prompt);
    expect(record.args.slice(-2)).toEqual(["-f", "-"]);
    if (WINDOWS) {
      expect(record.args).not.toContain("--agent");
      expect(record.args).not.toContain("prompt");
      expect(record.args.indexOf("-s")).toBeGreaterThan(
        record.args.indexOf("--model"),
      );
    } else {
      expect(record.args.indexOf("--agent")).toBeLessThan(
        record.args.indexOf("prompt"),
      );
    }
    expect(record.args.some((arg) => arg.includes("RAW"))).toBe(false);
    const set = invocation(records(), (args) => args.includes("set"));
    expect(set.args[set.args.indexOf("--model") + 1]).toBe("fake-model");
    expect(set.args.indexOf("--model")).toBeLessThan(set.args.indexOf("set"));
    const create = invocation(
      records(),
      (args) => args.includes("sessions") && args.includes("new"),
    );
    expect(create.args[create.args.indexOf("--model") + 1]).toBe("fake-model");
    expect(create.args.indexOf("--model")).toBeLessThan(
      create.args.indexOf("sessions"),
    );
  });

  it.skipIf(process.platform !== "win32")(
    "carries a prompt past the Windows command line cap the argv route refuses",
    async () => {
      const dir = makeTmp("acpx-prompt-stdin-big-");
      const prompt = `${"x".repeat(41_000)}\n[[text:BIG-PROMPT]]`;
      // The head behaviour: the same prompt on argv never reaches the child.
      const argvRoute = spawnSync(process.execPath, ["--version", prompt], {
        encoding: "utf8",
      });
      expect((argvRoute.error as NodeJS.ErrnoException | undefined)?.code).toBe(
        "ENAMETOOLONG",
      );

      const { runtime, records } = canary(dir, { agent: "agent-a" });
      const result = await runAcpxTurn(runtime, request(dir, prompt), {
        id: "fake-model",
      });

      expect(result.stop).toEqual({ kind: "done" });
      expect(result.text).toBe("BIG-PROMPT");
      const record = promptRecord(records());
      expect(record.prompt).toBe(prompt);
      // No argv element approximates the prompt; the whole text is on stdin.
      expect(record.args.every((arg) => arg.length < 1_000)).toBe(true);
    },
  );

  it("contains the stdin write when the child exits before reading it", async () => {
    const dir = makeTmp("acpx-prompt-stdin-early-");
    const script = path.join(dir, "exit-now.mjs");
    fs.writeFileSync(script, "process.exit(3);\n");
    const runtime: AcpxRuntime = {
      id: "acpx-early",
      command: { binary: process.execPath, prefix: [script] },
      acpx: { agent: "agent-a" },
      retention: "short",
      sessionDir: dir,
    };

    const result = await runPromptProcess(
      runtime,
      runtime.acpx,
      [],
      dir,
      { responseMs: 0, noProgressMs: 0, abortMs: 5_000 },
      new AcpxTranscriptParser(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "x".repeat(200_000),
    );

    expect(result.code).toBe(3);
    expect(result.aborted).toBe(false);
  });
});
