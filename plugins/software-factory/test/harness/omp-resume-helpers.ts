import fs from "node:fs";
import path from "node:path";
import type { OmpHarness } from "../../src/harness/omp/harness.js";
import type { Stop } from "../../src/harness/types.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";

function fakeOmpScript(
  logPath: string,
  promptsPath: string,
  promptDelayMs = 0,
): string {
  return `import fs from "node:fs";
import readline from "node:readline";
const argv = process.argv.slice(2);
const logPath = ${JSON.stringify(logPath)};
const promptsPath = ${JSON.stringify(promptsPath)};
const leaseMarkPath = logPath + ".lease-seen";
const promptDelayMs = ${JSON.stringify(promptDelayMs)};
fs.appendFileSync(logPath, JSON.stringify(argv) + "\\n");
const flag = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const model = flag("--model") ?? "unknown";
const resumeId = flag("--resume");
const fail = (message, code) => {
  process.stderr.write(message + "\\n");
  process.exit(code);
};
if (argv[0] === "models") {
  process.stdout.write(JSON.stringify({ models: [] }) + "\\n");
  process.exit(0);
}

// A resumed session that was pruned reports omp's "Session ... not found"
// wording before the ready frame. The retry launch then fails for real.
if (resumeId && (model === "provider/resume-retry" || model === "provider/resume-dead")) {
  fail("Session " + resumeId + " not found", 1);
}
if (!resumeId && model === "provider/resume-dead") {
  fail("de novo launch exploded", 1);
}
// Any other resume failure must surface as infra, not trigger a de-novo retry.
if (resumeId && model === "provider/resume-denied") {
  fail("permission denied opening session " + resumeId, 1);
}
// A lease-claim timeout is transient: the relaunch resumes the same session.
const leaseTimeout = () =>
  "Error: Session lease claim timed out " +
  "at SessionLease.claim (/usr/local/lib/omp/cli.js:26909:12) ".repeat(60);
if (model === "provider/lease-dead") {
  fail(leaseTimeout(), 1);
}
if (model === "provider/lease-retry" && !fs.existsSync(leaseMarkPath)) {
  fs.writeFileSync(leaseMarkPath, "seen\\n");
  fail(leaseTimeout(), 1);
}
if (!resumeId && model === "provider/crash-dead") {
  fail("de novo launch exploded", 1);
}

const sessionId = resumeId ?? (model === "provider/resume-retry" ? "fresh-session" : "live-1");
const write = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
write({ type: "ready", protocolVersion: 1 });
let prompted = false;
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
rl.on("line", async (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  const respond = (data) =>
    write({ id: frame.id, type: "response", command: frame.type, success: true, data });
  if (frame.type === "get_session_stats") {
    respond(prompted
      ? { sessionId, tokens: { input: 5, output: 3, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 }
      : { sessionId, tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 });
  } else if (frame.type === "get_last_assistant_text") {
    respond({ text: "resumed" });
  } else if (frame.type === "get_state") {
    respond({ sessionId, thinkingLevel: "low", model: { provider: "provider", id: model.split("/")[1] } });
  } else if (frame.type === "compact") {
    respond({});
  } else if (frame.type === "prompt") {
    prompted = true;
    fs.appendFileSync(promptsPath, JSON.stringify(frame.message) + "\\n");
    if (promptDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, promptDelayMs));
    }
    write({ type: "message_end", message: { role: "assistant", usage: { input: 5, output: 3 }, stopReason: "stop" } });
    write({ type: "prompt_result", id: frame.id, agentInvoked: true, status: "completed", sessionSettled: true });
  }
});
`;
}

export interface FakeOmp {
  binary: string;
  /** argv of every launch, in order. */
  invocations(): string[][];
  /** The message frame each prompted launch carried, in order. */
  prompts(): string[];
  cleanup(): void;
}

export function createFakeOmp(
  options: { promptDelayMs?: number } = {},
): FakeOmp {
  const tmp = makeTmp("omp-resume-");
  const logPath = path.join(tmp, "invocations.ndjson");
  const promptsPath = path.join(tmp, "prompts.ndjson");
  const binary = writeStubExecutable(
    tmp,
    "fake-omp.js",
    fakeOmpScript(logPath, promptsPath, options.promptDelayMs),
  );
  return {
    binary,
    invocations: () =>
      fs
        .readFileSync(logPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]),
    prompts: () =>
      fs
        .readFileSync(promptsPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string),
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}

export function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

export function stopDetailText(stop: Stop | undefined): string {
  if (!stop || (stop.kind !== "infra" && stop.kind !== "refusal")) return "";
  return stop.details ?? "";
}

export function compactRuntime(harness: OmpHarness): KernelRuntime {
  return {
    harnesses: new Map([[harness.id, harness]]),
  } as unknown as KernelRuntime;
}

export async function waitForPrompts(
  fake: FakeOmp,
  count: number,
): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    try {
      if (fake.prompts().length >= count) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${count} omp prompt(s)`);
}

/** The runtime's default launch home (`OmpRuntime.dirs().sessions`) for a harness. */
export function defaultHome(sessionDir: string): string {
  return path.join(sessionDir, "omp", "sessions");
}

export const silent = { responseMs: 0, noProgressMs: 0, abortMs: 10_000 };
