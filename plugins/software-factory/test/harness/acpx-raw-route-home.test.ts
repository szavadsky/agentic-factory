import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  acpxHomesDir,
  acpxStateRoot,
  prepareRawAgentHome,
  rawAgentHomeKey,
  rawLauncherPath,
  resolveAcpxAgentRoute,
} from "../../src/harness/acpx/raw-route.js";
import { pruneAcpxSessions } from "../../src/harness/acpx/retention.js";
import { makeTmp } from "../helpers/tmp.js";

function homePaths(root: string): { realHome: string; stateRoot: string } {
  const realHome = path.join(root, "real home");
  const stateRoot = path.join(root, "state");
  fs.mkdirSync(realHome, { recursive: true });
  return { realHome, stateRoot };
}

function readPreparedConfig(configPath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<
    string,
    unknown
  >;
}

function agentsOf(config: Record<string, unknown>): Record<string, unknown> {
  return config.agents as Record<string, unknown>;
}

function entryArgv(config: Record<string, unknown>, name: string): string[] {
  return (agentsOf(config)[name] as { argv: string[] }).argv;
}

interface LauncherResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runLauncher(
  args: string[],
  options: {
    env?: Record<string, string>;
    stdin?: string;
    cwd?: string;
    launcher?: string;
  } = {},
): Promise<LauncherResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--no-env-file", options.launcher ?? rawLauncherPath(), ...args],
      {
        env: { ...process.env, ...(options.env ?? {}) },
        cwd: options.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(options.stdin ?? "");
  });
}

function writeAgent(root: string, source: string): string {
  const file = path.join(root, "agent.mjs");
  fs.writeFileSync(file, source, "utf8");
  return file;
}

describe("raw acpx agent home preparation", () => {
  it("merges the user's config entries and leaves the user file byte-identical", async () => {
    const root = makeTmp("acpx-raw-home-");
    const { realHome, stateRoot } = homePaths(root);
    const userFile = path.join(realHome, ".acpx", "config.json");
    fs.mkdirSync(path.dirname(userFile), { recursive: true });
    const userText = `{
  "auth": { "token": "keep-me" },
  "permissions": { "allow": ["read"] },
  "agents": { "mine": { "argv": ["my-agent", "--acp"] } }
}
`;
    fs.writeFileSync(userFile, userText, "utf8");

    const prepared = await prepareRawAgentHome(
      ["/opt/agent bin/agent", "acp"],
      realHome,
      stateRoot,
    );

    expect(fs.readFileSync(userFile, "utf8")).toBe(userText);
    expect(fs.statSync(userFile).isFile()).toBe(true);
    expect(prepared.home).toBe(
      path.join(
        stateRoot,
        "acpx-homes",
        rawAgentHomeKey(["/opt/agent bin/agent", "acp"], realHome),
      ),
    );
    const config = readPreparedConfig(prepared.configPath);
    expect(config.auth).toEqual({ token: "keep-me" });
    expect(config.permissions).toEqual({ allow: ["read"] });
    expect(agentsOf(config).mine).toEqual({
      argv: ["my-agent", "--acp"],
    });
    expect(entryArgv(config, prepared.name)).toEqual([
      process.execPath,
      "--no-env-file",
      path.join(prepared.home, "launcher.mjs"),
      realHome,
      "/opt/agent bin/agent",
      "acp",
    ]);
  });

  it("treats an absent user config as empty and refreshes an unchanged config's mtime", async () => {
    const root = makeTmp("acpx-raw-home-");
    const { realHome, stateRoot } = homePaths(root);
    const first = await prepareRawAgentHome(
      ["/opt/plain-agent", "acp"],
      realHome,
      stateRoot,
    );
    const fixed = new Date("2024-01-02T03:04:05.000Z");
    fs.utimesSync(first.configPath, fixed, fixed);
    const stamped = fs.statSync(first.configPath).mtimeMs;

    const second = await prepareRawAgentHome(
      ["/opt/plain-agent", "acp"],
      realHome,
      stateRoot,
    );
    expect(second).toEqual(first);
    expect(fs.statSync(first.configPath).mtimeMs).toBeGreaterThan(stamped);
    expect(readPreparedConfig(first.configPath).auth).toBeUndefined();
  });

  it("keeps a just-prepared home whose unchanged old config survives cleanup", async () => {
    const root = makeTmp("acpx-raw-home-");
    const realHome = path.join(root, "home");
    fs.mkdirSync(realHome, { recursive: true });
    const stateRoot = acpxStateRoot(realHome);
    const argv = ["/opt/live-agent", "acp"];
    const first = await prepareRawAgentHome(argv, realHome, stateRoot);
    const oldTime = new Date(Date.now() - 72 * 60 * 60 * 1_000);
    fs.utimesSync(first.configPath, oldTime, oldTime);

    await prepareRawAgentHome(argv, realHome, stateRoot);
    const result = await pruneAcpxSessions({
      homeDir: realHome,
      retentionHours: 48,
      now: Date.now(),
      isProcessAlive: () => false,
    });

    expect(result.removedHomes).toBe(0);
    expect(fs.existsSync(first.home)).toBe(true);
    expect(fs.existsSync(first.configPath)).toBe(true);
  });

  it("gives different argv different homes and keeps spaced argv elements intact", async () => {
    const root = makeTmp("acpx-raw-home-");
    const { realHome, stateRoot } = homePaths(root);
    const argv = ["/opt/my agent/bin/agent", "arg with space", 'a"b'];
    const one = await prepareRawAgentHome(argv, realHome, stateRoot);
    const again = await prepareRawAgentHome(argv, realHome, stateRoot);
    const other = await prepareRawAgentHome(
      ["/opt/my agent/bin/agent", "other"],
      realHome,
      stateRoot,
    );
    expect(again.home).toBe(one.home);
    expect(other.home).not.toBe(one.home);
    expect(entryArgv(readPreparedConfig(one.configPath), one.name)).toEqual([
      process.execPath,
      "--no-env-file",
      path.join(one.home, "launcher.mjs"),
      realHome,
      ...argv,
    ]);
  });

  it("names the user config file when it is not valid JSON", async () => {
    const root = makeTmp("acpx-raw-home-");
    const { realHome, stateRoot } = homePaths(root);
    const userFile = path.join(realHome, ".acpx", "config.json");
    fs.mkdirSync(path.dirname(userFile), { recursive: true });
    fs.writeFileSync(userFile, "{not json", "utf8");

    await expect(
      prepareRawAgentHome(["/opt/agent", "acp"], realHome, stateRoot),
    ).rejects.toThrow(userFile);
  });

  it("lets several processes prepare the same home at once and leaves valid JSON", async () => {
    const root = makeTmp("acpx-raw-home-");
    const { realHome, stateRoot } = homePaths(root);
    const moduleUrl = pathToFileURL(
      path.resolve(import.meta.dir, "../../src/harness/acpx/raw-route.ts"),
    ).href;
    const worker = path.join(root, "prepare-worker.mjs");
    fs.writeFileSync(
      worker,
      `import { prepareRawAgentHome } from ${JSON.stringify(moduleUrl)};
const [argvJson, home, state] = process.argv.slice(2);
await prepareRawAgentHome(JSON.parse(argvJson), home, state);
`,
      "utf8",
    );
    const argv = ["/opt/concurrent-agent", "acp"];
    const args = [worker, JSON.stringify(argv), realHome, stateRoot];
    const codes = await Promise.all(
      Array.from(
        { length: 4 },
        () =>
          new Promise<number | null>((resolve, reject) => {
            const child = spawn(process.execPath, args, {
              stdio: "ignore",
              windowsHide: true,
            });
            child.on("error", reject);
            child.on("close", (code) => resolve(code));
          }),
      ),
    );
    expect(codes).toEqual([0, 0, 0, 0]);
    const homes = fs.readdirSync(path.join(stateRoot, "acpx-homes"));
    expect(homes).toHaveLength(1);
    const configPath = path.join(
      stateRoot,
      "acpx-homes",
      homes[0]!,
      ".acpx",
      "config.json",
    );
    const config = readPreparedConfig(configPath);
    const name = `factory-raw-${rawAgentHomeKey(argv, realHome)}`;
    expect(entryArgv(config, name)).toContain("/opt/concurrent-agent");
  });
});

describe.skipIf(process.platform !== "win32")(
  "raw acpx configured USERPROFILE",
  () => {
    it("expands {cwd} for a turn and drops it for a probe, keeping homes under the OS home", async () => {
      const root = makeTmp("acpx-raw-profile-");
      const cwd = path.join(root, "work");
      const osHome = path.join(root, "os home");
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(osHome, { recursive: true });
      const userFile = path.join(cwd, ".acpx", "config.json");
      fs.mkdirSync(path.dirname(userFile), { recursive: true });
      fs.writeFileSync(
        userFile,
        JSON.stringify({ auth: { token: "from-cwd" } }),
        "utf8",
      );
      const config = {
        agent: "/opt/raw-agent acp",
        raw: true,
        env: { USERPROFILE: "{cwd}" },
      };

      const turnRoute = await resolveAcpxAgentRoute(config, {
        cwd,
        homeDir: osHome,
      });
      expect(turnRoute.home).toBeDefined();
      expect(turnRoute.home!.startsWith(acpxHomesDir(osHome))).toBe(true);
      expect(turnRoute.home!.startsWith(cwd)).toBe(false);
      const turnConfig = readPreparedConfig(
        path.join(turnRoute.home!, ".acpx", "config.json"),
      );
      expect(turnConfig.auth).toEqual({ token: "from-cwd" });
      expect(entryArgv(turnConfig, turnRoute.selection[0]!)[3]).toBe(
        path.resolve(cwd),
      );

      const probeRoute = await resolveAcpxAgentRoute(config, {
        cwd,
        probe: true,
        homeDir: osHome,
      });
      expect(probeRoute.home).toBeDefined();
      expect(probeRoute.home!.startsWith(acpxHomesDir(osHome))).toBe(true);
      expect(probeRoute.home).not.toBe(turnRoute.home);
      const probeConfig = readPreparedConfig(
        path.join(probeRoute.home!, ".acpx", "config.json"),
      );
      expect(entryArgv(probeConfig, probeRoute.selection[0]!)[3]).toBe(
        os.homedir(),
      );
    });

    it("uses the OS home for creation and cleanup when HOME differs from USERPROFILE", async () => {
      const root = makeTmp("acpx-homes-root-");
      const homeA = path.join(root, "home-a");
      const homeB = path.join(root, "home-b");
      fs.mkdirSync(homeA, { recursive: true });
      fs.mkdirSync(homeB, { recursive: true });
      const saved = {
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
      };
      process.env.HOME = homeA;
      process.env.USERPROFILE = homeB;
      try {
        const osHome = os.homedir();
        expect(osHome).toBe(path.resolve(homeB));
        const route = await resolveAcpxAgentRoute(
          { agent: "/opt/raw-agent acp", raw: true },
          { cwd: root },
        );
        expect(route.home).toBeDefined();
        expect(route.home!.startsWith(acpxHomesDir(osHome))).toBe(true);
        const oldTime = new Date(Date.now() - 72 * 60 * 60 * 1_000);
        const configPath = path.join(route.home!, ".acpx", "config.json");
        fs.utimesSync(configPath, oldTime, oldTime);
        const result = await pruneAcpxSessions({
          sessionsDir: path.join(root, "sessions"),
          retentionHours: 48,
          now: Date.now(),
          isProcessAlive: () => false,
        });
        expect(result.removedHomes).toBe(1);
        expect(fs.existsSync(route.home!)).toBe(false);
      } finally {
        if (saved.HOME === undefined) delete process.env.HOME;
        else process.env.HOME = saved.HOME;
        if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = saved.USERPROFILE;
      }
    });
  },
);

describe("raw acpx agent launcher", () => {
  it("restores USERPROFILE and preserves spaced, quoted and & arguments and stdin", async () => {
    const root = makeTmp("acpx-raw-launcher-");
    const realHome = path.join(root, "real home");
    const acpxHome = path.join(root, "acpx home");
    const agent = writeAgent(
      root,
      `import fs from "node:fs";
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
fs.writeSync(1, JSON.stringify({ userprofile: process.env.USERPROFILE, args, stdin }));
`,
    );
    const special = ["with space", 'say "hi"', "a&b", ""];
    const result = await runLauncher(
      [realHome, process.execPath, agent, ...special],
      { env: { USERPROFILE: acpxHome }, stdin: "line one\nline two\n" },
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      userprofile: realHome,
      args: special,
      stdin: "line one\nline two\n",
    });
  });

  it("runs through the home's own launcher, whose path stays when the package moves", async () => {
    const root = makeTmp("raw-launcher shim-");
    const agent = writeAgent(root, "process.exit(Number(process.argv[2]));");
    const prepared = await prepareRawAgentHome(
      [process.execPath, agent, "7"],
      root,
      root,
    );
    const launcher = path.join(prepared.home, "launcher.mjs");
    expect(
      (await runLauncher([root, process.execPath, agent, "7"], { launcher }))
        .code,
    ).toBe(7);
    fs.writeFileSync(launcher, 'import "file:///moved/package.ts";\n');
    const again = await prepareRawAgentHome(
      [process.execPath, agent, "7"],
      root,
      root,
    );
    expect(entryArgv(readPreparedConfig(again.configPath), again.name)[2]).toBe(
      launcher,
    );
    expect(
      (await runLauncher([root, process.execPath, agent, "7"], { launcher }))
        .code,
    ).toBe(7);
  });

  it("does not load a .env from the cwd into the agent environment", async () => {
    const root = makeTmp("acpx-raw-launcher-");
    const realHome = path.join(root, "home");
    const key = "FACTORY_RAW_LAUNCHER_DOTENV_LEAK";
    const previous = process.env[key];
    delete process.env[key];
    try {
      fs.writeFileSync(path.join(root, ".env"), `${key}=leaked\n`, "utf8");
      const agent = writeAgent(
        root,
        `import fs from "node:fs";
fs.writeSync(1, JSON.stringify({ leak: process.env[${JSON.stringify(key)}] ?? null }));
`,
      );
      const result = await runLauncher(
        [realHome, process.execPath, "--no-env-file", agent],
        { cwd: root },
      );
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout).leak).toBeNull();
    } finally {
      if (previous !== undefined) process.env[key] = previous;
    }
  });

  it("forwards the agent's exit code", async () => {
    const root = makeTmp("acpx-raw-launcher-");
    const realHome = path.join(root, "home");
    const agent = writeAgent(root, "process.exit(Number(process.argv[2]));");

    const result = await runLauncher([realHome, process.execPath, agent, "7"]);
    expect(result.code).toBe(7);
  });

  it.skipIf(process.platform !== "win32")(
    "runs a .cmd agent in a spaced directory with arguments and stdin unchanged and forwards its exit code",
    async () => {
      const root = makeTmp("acpx-raw-launcher-cmd-");
      const realHome = path.join(root, "real home");
      const dir = path.join(root, "agent dir with space");
      fs.mkdirSync(realHome, { recursive: true });
      fs.mkdirSync(dir, { recursive: true });
      const payload = path.join(dir, "payload.js");
      fs.writeFileSync(
        payload,
        `import fs from "node:fs";
const stdin = fs.readFileSync(0, "utf8");
fs.writeSync(1, JSON.stringify({ args: process.argv.slice(2), stdin }));
process.exit(Number(process.env.RAW_LAUNCHER_EXIT ?? 0));
`,
        "utf8",
      );
      const shim = path.join(dir, "agent.cmd");
      fs.writeFileSync(
        shim,
        `@echo off\r\n"${process.execPath}" "%~dp0payload.js" %*\r\n`,
        "utf8",
      );

      const result = await runLauncher(
        [realHome, shim, "hello world", "a&echo b", "%OS%"],
        {
          env: { RAW_LAUNCHER_EXIT: "9" },
          stdin: "stdin line one\nstdin line two\n",
        },
      );
      expect(result.code).toBe(9);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual({
        args: ["hello world", "a&echo b", "%OS%"],
        stdin: "stdin line one\nstdin line two\n",
      });
    },
  );

  it("exits 127 with one stderr line when the agent cannot start", async () => {
    const root = makeTmp("acpx-raw-launcher-");
    const realHome = path.join(root, "home");
    const missing = path.join(root, "missing-agent");

    const result = await runLauncher([realHome, missing, "acp"]);
    expect(result.code).toBe(127);
    const lines = result.stderr.split(/\r?\n/).filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("missing-agent");
  });
});
