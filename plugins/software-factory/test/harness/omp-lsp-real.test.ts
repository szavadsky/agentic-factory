import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import {
  installLspConfig,
  ompLspConfig,
  turnLspConfigPath,
} from "../../src/harness/omp/lsp.js";
import {
  artifactLspConfigPath,
  writeArtifactLsp,
} from "../../src/kernel/artifact-lsp.js";
import { makeTmp } from "../helpers/tmp.js";

/** The real omp on PATH; the test below skips where it is not installed. */
const REAL_OMP = Bun.which("omp");
const OMP_BINARY = REAL_OMP ?? "";

const PROMPT = "Check the task file for diagnostics using the lsp tool.";

const NEUTRAL = {
  servers: {
    factory: {
      command: "yaml-language-server",
      args: ["--stdio"],
      fileTypes: [".yaml"],
      settings: { yaml: { validate: true } },
    },
  },
};

describe("omp artifact LSP install", () => {
  let root: string;

  beforeEach(() => {
    root = makeTmp("omp-lsp-install-");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("installs the omp form of the goal's harness-agnostic config into the turn cwd", async () => {
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    const { config } = await writeArtifactLsp(goalDir, recordsDir);
    const cwd = path.join(root, "task-worktree");
    fs.mkdirSync(cwd, { recursive: true });

    const target = await installLspConfig(cwd, config);
    expect(target).toBe(turnLspConfigPath(cwd));
    const installed = JSON.parse(fs.readFileSync(target, "utf8")) as {
      servers: Record<string, Record<string, unknown>>;
    };
    const neutral = JSON.parse(fs.readFileSync(config, "utf8")) as {
      servers: Record<string, Record<string, unknown>>;
    };
    expect(installed.servers.yamlls).toEqual({ disabled: true });
    for (const [name, server] of Object.entries(neutral.servers)) {
      expect(installed.servers[name]).toEqual({
        ...server,
        rootMarkers: ["."],
      });
    }
    // A user's own omp config keeps its precedence and is never touched.
    expect(target).not.toBe(path.join(cwd, ".omp", "lsp.json"));

    // A second install leaves the file alone (no churn on every turn).
    const before = fs.statSync(target).mtimeMs;
    await installLspConfig(cwd, config);
    expect(fs.statSync(target).mtimeMs).toBe(before);
  });

  it("translates the neutral config and keeps every server's settings", () => {
    expect(ompLspConfig(NEUTRAL)).toEqual({
      servers: {
        yamlls: { disabled: true },
        factory: {
          command: "yaml-language-server",
          args: ["--stdio"],
          fileTypes: [".yaml"],
          settings: { yaml: { validate: true } },
          rootMarkers: ["."],
        },
      },
    });
  });

  it("refuses to overwrite a tracked .omp/.lsp.json", async () => {
    const goalDir = path.join(root, "goal");
    const { config } = await writeArtifactLsp(
      goalDir,
      path.join(root, "records"),
    );
    const cwd = path.join(root, "tracked-worktree");
    fs.mkdirSync(path.join(cwd, ".omp"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".omp", ".lsp.json"), "user config\n");
    const init = Bun.spawnSync(["git", "init", "-q", cwd], {
      windowsHide: true,
    });
    expect(init.exitCode).toBe(0);
    const add = Bun.spawnSync(["git", "-C", cwd, "add", ".omp/.lsp.json"], {
      windowsHide: true,
    });
    expect(add.exitCode).toBe(0);

    await expect(installLspConfig(cwd, config)).rejects.toThrow(/is tracked/);
    expect(fs.readFileSync(path.join(cwd, ".omp", ".lsp.json"), "utf8")).toBe(
      "user config\n",
    );
  });

  it("fails loudly when the artifact config is missing or malformed", async () => {
    const cwd = path.join(root, "task-worktree");
    fs.mkdirSync(cwd, { recursive: true });
    await expect(
      installLspConfig(cwd, path.join(root, "absent.json")),
    ).rejects.toThrow(/ENOENT/);

    const malformed = path.join(root, "malformed.json");
    fs.writeFileSync(
      malformed,
      '{"servers":{"factory":{"command":"x"}}}\n',
      "utf8",
    );
    await expect(installLspConfig(cwd, malformed)).rejects.toThrow(
      /server "factory" is malformed/,
    );

    const noServers = path.join(root, "no-servers.json");
    fs.writeFileSync(noServers, "{}\n", "utf8");
    await expect(installLspConfig(cwd, noServers)).rejects.toThrow(
      /no servers map/,
    );
    expect(fs.existsSync(turnLspConfigPath(cwd))).toBe(false);
  });
});

/** One OpenAI-completions chunk in the shape omp's provider parses. */
function chunk(
  model: string,
  delta: Record<string, unknown>,
  finish: string | null,
): Record<string, unknown> {
  return {
    id: "mock-completion",
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

function sse(chunks: Record<string, unknown>[]): Response {
  const body =
    chunks.map((entry) => `data: ${JSON.stringify(entry)}\n\n`).join("") +
    "data: [DONE]\n\n";
  return new Response(body, {
    headers: { "content-type": "text/event-stream" },
  });
}

/**
 * A local OpenAI-completions provider that drives one omp turn: for the task
 * prompt it returns an `lsp` tool call asking for diagnostics on `taskPath`,
 * then echoes the tool result as the assistant's final text. Non-task probes
 * get a plain number.
 */
function mockProvider(taskPath: string): {
  baseUrl: string;
  toolResults: string[];
  stop: () => void;
} {
  const toolResults: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.method !== "POST") return new Response("", { status: 404 });
      const raw = await req.text();
      if (raw.length === 0) return new Response("", { status: 404 });
      const body = JSON.parse(raw) as {
        model?: string;
        messages?: { role?: string; content?: unknown }[];
      };
      const model = body.model ?? "mock-model";
      const messages = body.messages ?? [];
      const userText = messages
        .filter((message) => message.role === "user")
        .map((message) =>
          typeof message.content === "string"
            ? message.content
            : JSON.stringify(message.content),
        )
        .join("\n");
      if (!userText.includes(PROMPT)) {
        return sse([
          chunk(model, { role: "assistant", content: "391" }, null),
          chunk(model, {}, "stop"),
        ]);
      }
      const toolMessage = [...messages]
        .reverse()
        .find((message) => message.role === "tool");
      if (!toolMessage) {
        return sse([
          chunk(
            model,
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_lsp",
                  type: "function",
                  function: {
                    name: "lsp",
                    arguments: JSON.stringify({
                      action: "diagnostics",
                      file: taskPath,
                    }),
                  },
                },
              ],
            },
            null,
          ),
          chunk(model, {}, "tool_calls"),
        ]);
      }
      const result =
        typeof toolMessage.content === "string"
          ? toolMessage.content
          : JSON.stringify(toolMessage.content);
      toolResults.push(result);
      return sse([
        chunk(
          model,
          { role: "assistant", content: `DIAGNOSTICS: ${result}` },
          null,
        ),
        chunk(model, {}, "stop"),
      ]);
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    toolResults,
    stop: () => server.stop(true),
  };
}

describe("omp artifact LSP with a real omp binary", () => {
  it.skipIf(REAL_OMP === null)(
    "shows the frontmatter diagnostic for a malformed task file",
    async () => {
      const root = makeTmp("omp-lsp-real-");
      const goalDir = path.join(root, "goal");
      const recordsDir = path.join(root, "records");
      const tasksDir = path.join(goalDir, "tasks");
      const homeDir = path.join(root, "home");
      const agentDir = path.join(homeDir, ".omp", "agent");
      fs.mkdirSync(tasksDir, { recursive: true });
      fs.mkdirSync(agentDir, { recursive: true });
      // The hermetic guard allows harness binaries under TMPDIR only; link the
      // real binary there so this runs the installed omp hermetically.
      const omp = path.join(root, path.basename(OMP_BINARY));
      if (process.platform === "win32") fs.copyFileSync(OMP_BINARY, omp);
      else fs.symlinkSync(OMP_BINARY, omp);
      const taskPath = path.join(tasksDir, "broken.md");
      fs.writeFileSync(
        taskPath,
        "---\nslug: broken\ntitle: Broken task\nkind: banana\n---\n\nBody.\n",
        "utf8",
      );
      const provider = mockProvider(taskPath);
      fs.writeFileSync(
        path.join(agentDir, "models.yml"),
        [
          "providers:",
          "  localmock:",
          `    baseUrl: ${provider.baseUrl}`,
          "    api: openai-completions",
          "    apiKey: test-key",
          "    models:",
          "      - id: mock-model",
          "        name: Mock Model",
          "        supportsTools: true",
          "        reasoning: false",
          "",
        ].join("\n"),
        "utf8",
      );
      const savedHome = process.env.HOME;
      const savedProfile = process.env.USERPROFILE;
      process.env.HOME = homeDir;
      process.env.USERPROFILE = homeDir;
      try {
        await writeArtifactLsp(goalDir, recordsDir);
        const harness = new OmpHarness({
          retention: "short",
          binary: omp,
          sessionDir: path.join(root, "sessions"),
          lspConfig: artifactLspConfigPath(goalDir),
          readyTimeoutMs: 60_000,
        });
        const result = await harness.turn({
          model: { id: "localmock/mock-model" },
          cwd: goalDir,
          prompt: PROMPT,
          opaque: { tools: ["lsp"] },
          timeouts: { responseMs: 0, noProgressMs: 60_000, abortMs: 120_000 },
        });
        expect(result.stop).toEqual({ kind: "done" });
        expect(fs.existsSync(turnLspConfigPath(goalDir))).toBe(true);
        // The frontmatter server's diagnostic reached the lsp tool through
        // omp's own LSP client, not a client the test spawned.
        expect(provider.toolResults).toHaveLength(1);
        expect(provider.toolResults[0]).toContain("factory-task");
        expect(provider.toolResults[0]).toContain('kind "banana"');
        expect(result.text).toContain("factory-task");
        expect(result.text).toContain('kind "banana"');
      } finally {
        if (savedHome === undefined) delete process.env.HOME;
        else process.env.HOME = savedHome;
        if (savedProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = savedProfile;
        provider.stop();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    180_000,
  );
});
