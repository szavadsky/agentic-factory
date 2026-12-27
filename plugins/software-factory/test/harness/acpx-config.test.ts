import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendAgentArgs,
  resolveAcpxCommand,
  resolveRawAgentArgv,
} from "../../src/harness/acpx/command.js";
import { ConfigError, loadConfigs } from "../../src/kernel/config.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";

const PACKAGE = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const ACPX_COMMAND = path.join(PACKAGE, "src/harness/acpx/command.ts");
const HARNESSES = path.join(PACKAGE, "src/cli/harnesses.ts");

function tmpDir(): string {
  return makeTmp("factory-binary-");
}

function executable(dir: string, name: string): string {
  return writeStubExecutable(dir, name, "process.exit(0);");
}

/**
 * Bun.which reads PATH at process start, so a PATH case runs in a child with
 * PATH limited to `dir`; that is the only way to prove which lookup wins.
 */
function probe(
  dir: string,
  source: string,
  env: Record<string, string> = {},
): string {
  const script = path.join(dir, "probe.ts");
  fs.writeFileSync(script, source);
  const child = Bun.spawnSync([process.execPath, script], {
    cwd: dir,
    env: { ...process.env, PATH: dir, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return child.stdout.toString().trim();
}

describe("harness binary resolution", () => {
  harnessBinaryResolutionPart1();
  harnessBinaryResolutionPart2();
  harnessBinaryResolutionPart3();
  harnessBinaryResolutionPart4();
  harnessBinaryResolutionPart5();
});

function harnessBinaryResolutionPart1() {
  it("takes the configured acpx path over PATH", () => {
    const dir = tmpDir();
    try {
      const override = executable(dir, "acpx-override");
      expect(resolveAcpxCommand(override)).toEqual({
        binary: override,
        prefix: [],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores ACPX_PATH and resolves acpx through PATH", () => {
    const dir = tmpDir();
    try {
      const onPath = executable(dir, "acpx");
      const out = probe(
        dir,
        `import { resolveAcpxCommand } from ${JSON.stringify(ACPX_COMMAND)};
console.log(JSON.stringify(resolveAcpxCommand()));`,
        { ACPX_PATH: "/nonexistent/acpx-from-env" },
      );
      expect(JSON.parse(out)).toEqual({ binary: onPath, prefix: [] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the bunx acpx fallback when acpx is not on PATH", () => {
    const dir = tmpDir();
    try {
      const bunx = executable(dir, "bunx");
      const out = probe(
        dir,
        `import { resolveAcpxCommand } from ${JSON.stringify(ACPX_COMMAND)};
console.log(JSON.stringify(resolveAcpxCommand(undefined, process.cwd())));`,
      );
      expect(JSON.parse(out)).toEqual({
        binary: bunx,
        prefix: ["acpx@latest"],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

function harnessBinaryResolutionPart2() {
  it("resolves each harness from its config override, then PATH", () => {
    const dir = tmpDir();
    try {
      const onPath = executable(dir, "acpx");
      const out = probe(
        dir,
        `import { resolveHarnessBinaries } from ${JSON.stringify(HARNESSES)};
console.log(JSON.stringify(resolveHarnessBinaries({
  plain: { acpx: { agent: "plain" } },
  pinned: { binary: "/opt/acpx-pinned", acpx: { agent: "pinned" } },
  nova: { acpx: { agent: "/opt/nova/bin/nova acp", raw: true } },
})));`,
      );
      expect(JSON.parse(out)).toEqual({
        plain: onPath,
        pinned: "/opt/acpx-pinned",
        // A raw agent names its own executable; `binary` is the dispatcher.
        nova: "/opt/nova/bin/nova",
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs the declared package of a raw agent that is not installed", () => {
    const dir = tmpDir();
    try {
      const bun = executable(dir, "bun");
      const installed = executable(dir, "tool-here");
      const out = probe(
        dir,
        `import { resolveRawAgentArgv } from ${JSON.stringify(ACPX_COMMAND)};
const argv = (agent) => resolveRawAgentArgv({ agent, packages: { "tool-gone": "@scope/tool" } }, undefined);
console.log(JSON.stringify([argv("tool-gone acp"), argv("tool-here acp"), argv("/opt/tool acp"), argv("other-gone acp")]));`,
      );
      expect(JSON.parse(out)).toEqual([
        [bun, "x", "@scope/tool@latest", "acp"],
        [installed, "acp"],
        ["/opt/tool", "acp"],
        ["other-gone", "acp"],
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps quoted and appended arguments whole", () => {
    const agent = appendAgentArgs(
      `"C:\\Program Files\\tool\\tool.cmd" acp --name='a b'`,
      ["--settings", "C:\\User Data\\x.yaml"],
    );
    expect(resolveRawAgentArgv({ agent }, undefined).slice(1)).toEqual([
      "acp",
      "--name=a b",
      "--settings",
      "C:\\User Data\\x.yaml",
    ]);
    expect(
      resolveRawAgentArgv({ agent: `"/opt/my tools/x" acp` }, undefined),
    ).toEqual(["/opt/my tools/x", "acp"]);
  });
}

function harnessBinaryResolutionPart3() {
  it("reads per-harness binary overrides from the run config", () => {
    const root = tmpDir();
    try {
      fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
      fs.writeFileSync(
        path.join(root, ".factory/run.yaml"),
        [
          "harnesses:",
          "  agent-a:",
          "    binary: /opt/acpx-override",
          "    acpx: { agent: agent-a }",
          "    compaction: { enabled: false, reason: no compact command }",
          "",
        ].join("\n"),
      );
      const configs = loadConfigs(root);
      expect(configs.run.harnesses!["agent-a"]!.binary).toBe(
        "/opt/acpx-override",
      );
      expect(configs.run.harnesses!["agent-a"]!.acpx!.agent).toBe("agent-a");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function harnessBinaryResolutionPart4() {
  it("rejects a harness entry that neither binds an adapter nor a binary", () => {
    const root = tmpDir();
    try {
      fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
      fs.writeFileSync(
        path.join(root, ".factory/run.yaml"),
        "harnesses:\n  agent-a:\n    compaction: { enabled: true }\n",
      );
      expect(() => loadConfigs(root)).toThrow(ConfigError);
      try {
        loadConfigs(root);
      } catch (err) {
        expect((err as ConfigError).findings).toContainEqual(
          expect.objectContaining({
            key: "harnesses.agent-a",
            message: expect.stringContaining("acpx"),
          }),
        );
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function harnessBinaryResolutionPart5() {
  it("resolves a bare raw agent from PATH, then the plugin bin dir", () => {
    const onPathDir = tmpDir();
    const pluginDir = tmpDir();
    try {
      const onPath = executable(onPathDir, "agent-on-path");
      executable(pluginDir, "agent-on-path");
      const plugin = executable(pluginDir, "agent-plugin");
      const out = probe(
        onPathDir,
        `import { resolveRawAgentArgv } from ${JSON.stringify(ACPX_COMMAND)};
console.log(JSON.stringify({
  onPath: resolveRawAgentArgv({ agent: "agent-on-path acp" }, ${JSON.stringify(pluginDir)}),
  pluginCommand: resolveRawAgentArgv({ agent: "agent-plugin acp" }, ${JSON.stringify(pluginDir)}),
  pluginBinary: resolveRawAgentArgv({ agent: "agent-plugin" }, ${JSON.stringify(pluginDir)})[0],
  missing: resolveRawAgentArgv({ agent: "agent-missing" }, ${JSON.stringify(pluginDir)})[0],
  explicit: resolveRawAgentArgv({ agent: "/opt/agent/bin/agent-x acp" }, ${JSON.stringify(pluginDir)}),
}));`,
      );
      expect(JSON.parse(out)).toEqual({
        onPath: [onPath, "acp"],
        pluginCommand: [plugin, "acp"],
        pluginBinary: plugin,
        missing: "agent-missing",
        explicit: ["/opt/agent/bin/agent-x", "acp"],
      });
    } finally {
      fs.rmSync(onPathDir, { recursive: true, force: true });
      fs.rmSync(pluginDir, { recursive: true, force: true });
    }
  });
}
