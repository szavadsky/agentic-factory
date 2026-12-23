import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRealHarnesses } from "../../src/cli/harnesses.js";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import { ompLspConfig, turnLspConfigPath } from "../../src/harness/omp/lsp.js";
import { writeArtifactLsp } from "../../src/kernel/artifact-lsp.js";
import { FrameReader, sendFrame } from "../helpers/lsp-frames.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";

const FAKE_OMP = `import fs from "node:fs";
import readline from "node:readline";
const argv = process.argv.slice(2);
if (process.env.FAKE_OMP_ARGV) fs.appendFileSync(process.env.FAKE_OMP_ARGV, JSON.stringify(argv) + "\\n");
if (argv[0] === "models") {
  process.stdout.write(JSON.stringify({ models: [] }) + "\\n");
  process.exit(0);
}
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
let stats = { tokens: { input: 0, output: 0 }, cost: 0 };
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.type === "prompt") {
    process.stdout.write(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", usage: { input: 10, output: 5 }, stopReason: "stop" }
    }) + "\\n");
    if (frame.message === "quick") {
      stats = { tokens: { input: 1, output: 1 }, cost: 0.001 };
      process.stdout.write(JSON.stringify({
        type: "prompt_result", id: frame.id, agentInvoked: true,
        status: "completed", sessionSettled: true,
      }) + "\\n");
    }
  } else if (frame.type === "abort") {
    process.exit(0);
  } else {
    const data = frame.type === "get_last_assistant_text"
      ? { text: "done" }
      : frame.type === "get_session_stats"
        ? stats
        : { tokens: { input: 0, output: 0 }, cost: 0 };
    process.stdout.write(JSON.stringify({
      id: frame.id, type: "response", command: frame.type, success: true, data,
    }) + "\\n");
  }
});
`;

function fixture(lspConfig?: string): {
  harness: OmpHarness;
  dir: string;
  cwd: string;
  argvFile: string;
  binary: string;
  cleanup: () => void;
} {
  const dir = makeTmp("omp-lsp-");
  const binary = writeStubExecutable(dir, "fake-omp.js", FAKE_OMP);
  const argvFile = path.join(dir, "argv.jsonl");
  process.env.FAKE_OMP_ARGV = argvFile;
  const cwd = path.join(dir, "worktree");
  fs.mkdirSync(cwd, { recursive: true });
  return {
    harness: new OmpHarness({
      retention: "short",
      binary,
      sessionDir: path.join(dir, "sessions"),
      // The fake records argv through the parent env, which children inherit.
      readyTimeoutMs: 60_000,
      lspConfig,
    }),
    dir,
    cwd,
    argvFile,
    binary,
    cleanup: () => {
      delete process.env.FAKE_OMP_ARGV;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function argv(file: string): string[] {
  return JSON.parse(
    fs.readFileSync(file, "utf8").trim().split("\n").at(-1)!,
  ) as string[];
}

describe("omp artifact LSP", () => {
  ompArtifactLSPPart1();
  ompArtifactLSPPart2();
  ompArtifactLSPSession();
});

/** One JSON-RPC frame from the YAML language server. */
interface LspFrame {
  id?: number | string;
  method?: string;
  params?: {
    items?: { section?: string; scopeUri?: string }[];
    uri?: string;
    diagnostics?: { message?: string }[];
  };
  result?: unknown;
}

/** Minimal LSP client speaking Content-Length frames to the YAML server. */
class YamlLspClient {
  private readonly frames: FrameReader<LspFrame>;
  private readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private readonly settings: Record<string, unknown>;
  private readonly fileUri: string;
  private readonly goalUri: string;

  constructor(
    command: string,
    args: string[],
    settings: Record<string, unknown>,
    fileUri: string,
    goalUri: string,
  ) {
    this.settings = settings;
    this.fileUri = fileUri;
    this.goalUri = goalUri;
    this.proc = Bun.spawn([command, ...args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    this.frames = new FrameReader<LspFrame>(this.proc.stdout);
  }

  private send(message: Record<string, unknown>): void {
    sendFrame(this.proc, message);
  }

  /**
   * Reads frames, answering config requests, until the server publishes
   * diagnostics for the file: a non-empty report returns at once; otherwise
   * the latest (empty) report arrives once the schema lookup settles and the
   * capped sweep returns it.
   */
  async diagnostics(): Promise<{ message?: string }[]> {
    let latest: { message?: string }[] = [];
    for (let count = 0; count < 30; count++) {
      const frame = await this.frames.nextOrUndefined();
      if (!frame) return latest;
      if (frame.method === "workspace/configuration") {
        this.answerConfiguration(frame);
        continue;
      }
      if (
        frame.method === "textDocument/publishDiagnostics" &&
        frame.params?.uri === this.fileUri
      ) {
        latest = frame.params.diagnostics ?? [];
        if (latest.length > 0) return latest;
      }
    }
    return latest;
  }

  /** Answers a config request from the server's pull-based settings. */
  private answerConfiguration(frame: LspFrame): void {
    const items = frame.params?.items ?? [];
    const result = items.map((item) => {
      if (item.section === "yaml" || item.section === "[yaml]")
        return this.settings["yaml"];
      return {};
    });
    this.send({ id: frame.id, result });
  }

  /**
   * Reads frames, answering config requests, until the server's first
   * diagnostics report for the file. After a change the schema is already
   * loaded, so the first report is the re-validated answer: no settle sweep,
   * and no wait for frames the server never sends.
   */
  async firstDiagnostics(): Promise<{ message?: string }[]> {
    for (let count = 0; count < 30; count++) {
      const frame = await this.frames.nextOrUndefined();
      if (!frame) return [];
      if (frame.method === "workspace/configuration") {
        this.answerConfiguration(frame);
        continue;
      }
      if (
        frame.method === "textDocument/publishDiagnostics" &&
        frame.params?.uri === this.fileUri
      ) {
        return frame.params.diagnostics ?? [];
      }
    }
    return [];
  }

  /** Opens the file with `text`, awaiting the server's diagnostics. */
  async open(text: string): Promise<{ message?: string }[]> {
    this.send({
      method: "textDocument/didOpen",
      params: {
        textDocument: {
          uri: this.fileUri,
          languageId: "yaml",
          version: 1,
          text,
        },
      },
    });
    return this.diagnostics();
  }

  /** Replaces the open document with `text`, awaiting re-validated diagnostics. */
  async change(text: string): Promise<{ message?: string }[]> {
    this.send({
      method: "textDocument/didChange",
      params: {
        textDocument: { uri: this.fileUri, version: 2 },
        contentChanges: [{ text }],
      },
    });
    return this.firstDiagnostics();
  }

  async close(): Promise<void> {
    this.send({ method: "exit" });
    this.proc.kill();
    await this.proc.exited;
  }

  async start(): Promise<void> {
    this.send({
      id: 1,
      method: "initialize",
      params: {
        processId: null,
        rootUri: this.goalUri,
        capabilities: { workspace: { configuration: true } },
        workspaceFolders: [{ uri: this.goalUri, name: "goal" }],
      },
    });
    await this.frames.next();
    this.send({ method: "initialized", params: {} });
    this.send({
      method: "workspace/didChangeConfiguration",
      params: { settings: this.settings },
    });
  }
}

interface LspServerConfig {
  command: string;
  args: string[];
  settings: Record<string, unknown>;
}

function lspServer(installed: string): LspServerConfig {
  const parsed = JSON.parse(fs.readFileSync(installed, "utf8")) as {
    servers: Record<string, LspServerConfig>;
  };
  return parsed.servers["factory-artifacts"]!;
}

async function runOmpTurnWithLsp(
  f: ReturnType<typeof fixture>,
  config: string,
): Promise<string> {
  const result = await f.harness.turn({
    model: { id: "provider/model" },
    cwd: f.cwd,
    prompt: "quick",
    timeouts: { responseMs: 0, noProgressMs: 30_000, abortMs: 120_000 },
  });
  expect(result.stop.kind).toBe("done");
  expect(argv(f.argvFile)).not.toContain("--no-lsp");
  const installed = turnLspConfigPath(f.cwd);
  expect(JSON.parse(fs.readFileSync(installed, "utf8"))).toEqual(
    ompLspConfig(JSON.parse(fs.readFileSync(config, "utf8"))),
  );
  return installed;
}

function ompArtifactLSPSession() {
  it("validates a broken outcome.yaml with the generated artifact LSP config through an omp session from a directory containing '#' and parentheses", async () => {
    const root = makeTmp("omp-lsp-session-");
    const goalDir = path.join(root, "goal #1 (copy)");
    const recordDir = path.join(goalDir, "records", "r1");
    fs.mkdirSync(recordDir, { recursive: true });
    fs.writeFileSync(path.join(goalDir, "class.yaml"), "class: bigger\n");
    const outcomePath = path.join(recordDir, "outcome.yaml");
    fs.writeFileSync(outcomePath, "status: banana\nsummary: hi\n");
    const { config } = await writeArtifactLsp(
      goalDir,
      path.join(goalDir, "records"),
    );
    const f = fixture(config);
    let client: YamlLspClient | undefined;
    try {
      const installed = await runOmpTurnWithLsp(f, config);
      const server = lspServer(installed);
      client = new YamlLspClient(
        server.command,
        server.args,
        server.settings,
        pathToFileURL(outcomePath).href,
        pathToFileURL(goalDir).href,
      );
      await client.start();
      const broken = await client.open("status: banana\nsummary: hi\n");
      expect(broken.length).toBeGreaterThan(0);
      expect(broken[0]?.message).toContain("done");
      expect(broken[0]?.message).toContain("Valid values");
      expect(broken[0]?.message).toContain("upscope");
      const valid = await client.change("status: done\nsummary: ok\n");
      expect(valid).toEqual([]);
    } finally {
      await client?.close();
      f.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 300_000);
}

function ompArtifactLSPPart1() {
  it("installs the config into the turn cwd and drops --no-lsp", async () => {
    const dir = makeTmp("omp-lsp-src-");
    const config = path.join(dir, "lsp.json");
    const content = JSON.stringify({
      servers: {
        factory: {
          command: "yaml-language-server",
          args: ["--stdio"],
          fileTypes: [".yaml"],
        },
      },
    });
    fs.writeFileSync(config, content);
    const f = fixture(config);
    try {
      const result = await f.harness.turn({
        model: { id: "provider/model" },
        cwd: f.cwd,
        prompt: "quick",
        timeouts: { responseMs: 0, noProgressMs: 30_000, abortMs: 120_000 },
      });
      expect(result.stop.kind).toBe("done");
      const args = argv(f.argvFile);
      expect(args).not.toContain("--no-lsp");
      const installed = turnLspConfigPath(f.cwd);
      expect(JSON.parse(fs.readFileSync(installed, "utf8"))).toEqual(
        ompLspConfig(JSON.parse(content)),
      );
    } finally {
      f.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
}

function ompArtifactLSPPart2() {
  it("passes the launch's config through the real harness factory", async () => {
    const f = fixture();
    const source = path.join(f.dir, "canonical.json");
    const content = JSON.stringify({
      servers: {
        factory: {
          command: "yaml-language-server",
          args: ["--stdio"],
          fileTypes: [".yaml"],
        },
      },
    });
    fs.writeFileSync(source, content);
    try {
      const harnesses = createRealHarnesses({
        retention: "short",
        sessionDir: path.join(f.dir, "factory-sessions"),
        harnesses: {
          omp: {
            binary: f.binary,
            compaction: { enabled: true },
          },
        },
        lsp: { config: source },
      });
      const result = await harnesses.omp!.turn({
        model: { id: "provider/model" },
        cwd: f.cwd,
        prompt: "quick",
        timeouts: { responseMs: 0, noProgressMs: 30_000, abortMs: 120_000 },
      });
      expect(result.stop.kind).toBe("done");
      expect(argv(f.argvFile)).not.toContain("--no-lsp");
      expect(
        JSON.parse(fs.readFileSync(turnLspConfigPath(f.cwd), "utf8")),
      ).toEqual(ompLspConfig(JSON.parse(content)));
    } finally {
      f.cleanup();
    }
  }, 180_000);

  it("keeps --no-lsp and installs nothing when the run config disables LSP", async () => {
    const f = fixture();
    try {
      const result = await f.harness.turn({
        model: { id: "provider/model" },
        cwd: f.cwd,
        prompt: "quick",
        timeouts: { responseMs: 0, noProgressMs: 30_000, abortMs: 120_000 },
      });
      expect(result.stop.kind).toBe("done");
      expect(argv(f.argvFile)).toContain("--no-lsp");
      expect(fs.existsSync(turnLspConfigPath(f.cwd))).toBe(false);
    } finally {
      f.cleanup();
    }
  }, 180_000);
}
