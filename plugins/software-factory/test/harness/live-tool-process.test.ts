import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type {
  OsProcess,
  ProcessCommand,
  SandboxCommand,
} from "../../src/core/os/types.js";
import { runInSandbox } from "../../src/core/sandbox.js";
import { AcpxTranscriptParser } from "../../src/harness/acpx/transcript.js";
import { classifyProcess } from "../../src/harness/acpx/turn/attempts.js";
import {
  findWrappedCommandChain,
  hasDescendantProcess,
  matchesWrappedCommand,
  readShebang,
} from "../../src/harness/acpx/turn/live-tool-process.js";
import { runPromptProcess } from "../../src/harness/acpx/turn/process.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";
import {
  isResponseTimeout,
  isRetryableInfra,
} from "../../src/harness/fallback.js";
import { zeroUsage } from "../../src/harness/usage.js";
import { makeTmp } from "../helpers/tmp.js";
import { runScript } from "./acpx-turn-liveness-fixtures.js";
import { BWRAP, bwrapBase } from "./sandbox-helpers.js";

describe("hasDescendantProcess", () => {
  it("finds a tool below a console host and never counts the host itself", () => {
    const host: OsProcess = {
      pid: 200,
      ppid: 100,
      pgid: 100,
      name: "conhost.exe",
    };
    const roots = new Set([100]);
    const table: OsProcess[] = [{ pid: 100, ppid: 1, pgid: 100 }, host];
    expect(hasDescendantProcess(table, roots, roots)).toBe(false);
    expect(
      hasDescendantProcess(
        [...table, { pid: 300, ppid: 200, pgid: 100, name: "build.exe" }],
        roots,
        roots,
      ),
    ).toBe(true);
  });

  it("returns true for a direct child of the prompt leader", () => {
    const table: OsProcess[] = [
      { pid: 100, ppid: 1, pgid: 100 },
      { pid: 200, ppid: 100, pgid: 100 },
    ];
    expect(hasDescendantProcess(table, new Set([100]), new Set([100]))).toBe(
      true,
    );
  });

  it("ignores idle queue-owner and agent wrappers with no subprocess", () => {
    const table: OsProcess[] = [
      { pid: 100, ppid: 1, pgid: 100 },
      { pid: 110, ppid: 100, pgid: 110 },
      { pid: 120, ppid: 110, pgid: 120 },
    ];
    expect(
      hasDescendantProcess(
        table,
        new Set([100, 110, 120]),
        new Set([100, 110, 120]),
      ),
    ).toBe(false);
  });

  it("detects a tool subprocess running beneath ignored wrappers", () => {
    const table: OsProcess[] = [
      { pid: 100, ppid: 1, pgid: 100 },
      { pid: 110, ppid: 100, pgid: 110 },
      { pid: 120, ppid: 110, pgid: 120 },
      { pid: 200, ppid: 120, pgid: 120 },
    ];
    expect(
      hasDescendantProcess(
        table,
        new Set([100, 110, 120]),
        new Set([100, 110, 120]),
      ),
    ).toBe(true);
  });

  it("detects a detached seam-marked subprocess", () => {
    const table: OsProcess[] = [
      { pid: 100, ppid: 1, pgid: 100 },
      { pid: 300, ppid: 1, pgid: 300, seam: "launch-1:seam-a/child" },
    ];
    expect(
      hasDescendantProcess(table, new Set([100]), new Set([100]), {
        launchId: "launch-1",
        seamId: "seam-a",
      }),
    ).toBe(true);
    expect(
      hasDescendantProcess(table, new Set([100]), new Set([100]), {
        launchId: "launch-1",
        seamId: "seam-b",
      }),
    ).toBe(false);
  });

  it("returns false when no descendant or seam member exists", () => {
    const table: OsProcess[] = [
      { pid: 100, ppid: 1, pgid: 100 },
      { pid: 999, ppid: 1, pgid: 999 },
    ];
    expect(hasDescendantProcess(table, new Set([100]), new Set([100]))).toBe(
      false,
    );
  });
});

describe("response timeout retry policy", () => {
  it("retries response timeouts while keeping bare, no-progress and abort timeouts final", () => {
    const response = {
      kind: "infra" as const,
      cause: "timeout" as const,
      details: "response timeout 150ms exceeded",
    };
    const responseWithProbe = {
      kind: "infra" as const,
      cause: "timeout" as const,
      details: "response timeout 150ms exceeded (probe: reply Silent 1min)",
    };
    const noProgress = {
      kind: "infra" as const,
      cause: "timeout" as const,
      details: "no-progress timeout 150ms exceeded",
    };
    const abort = {
      kind: "infra" as const,
      cause: "timeout" as const,
      details: "abort timeout 500ms exceeded",
    };
    const bare = { kind: "infra" as const, cause: "timeout" as const };
    expect(isResponseTimeout(response)).toBe(true);
    expect(isResponseTimeout(responseWithProbe)).toBe(true);
    expect(isRetryableInfra(response)).toBe(true);
    expect(isRetryableInfra(responseWithProbe)).toBe(true);
    expect(isRetryableInfra(noProgress)).toBe(false);
    expect(isRetryableInfra(abort)).toBe(false);
    expect(isRetryableInfra(bare)).toBe(false);
  });

  it("names the extended abort bound a declared wait fired", () => {
    const stop = classifyProcess(
      {
        code: null,
        signal: null,
        stderr: "",
        timedOut: true,
        timeoutTier: "abort",
        timeoutMs: 620,
        probeNote: "reply Silent 0.01min",
        aborted: false,
      },
      { text: "", usage: zeroUsage(), errors: [] },
      { responseMs: 0, noProgressMs: 20, abortMs: 100 },
    );
    expect(stop).toEqual({
      kind: "infra",
      cause: "timeout",
      details: "abort timeout 620ms exceeded (probe: reply Silent 0.01min)",
    });
  });
});

function writeToolScript(
  dir: string,
  name: string,
  body: string,
  shebang?: string,
): string {
  const script = path.join(dir, name);
  const head = shebang ? `${shebang}\n` : "";
  fs.writeFileSync(
    script,
    `${head}const fs = require("node:fs");
const write = (message) => fs.writeSync(1, JSON.stringify(message) + "\\n");
write({
  jsonrpc: "2.0",
  method: "session/update",
  params: {
    sessionId: "liveness",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "tool",
      kind: "execute",
      status: "in_progress",
    },
  },
});
${body}
`,
    shebang ? { mode: 0o755 } : undefined,
  );
  return script;
}

const NEVER_RETURNING_TOOL = "setInterval(() => {}, 1_000);";
const HUNG_LIVE_TOOL = `const { spawn } = require("node:child_process");
spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], { stdio: "ignore" });
setInterval(() => {}, 1_000);`;

const TIMEOUT_BIN = Bun.which("timeout");
const NODE_BIN = Bun.which("node");

function forkAndWaitShellWrapper(dir: string, execPrefix = ""): SandboxCommand {
  const file = path.join(
    dir,
    execPrefix ? "supervisor-wrapper.sh" : "fork-wrapper.sh",
  );
  fs.writeFileSync(
    file,
    `#!/bin/sh
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
[ "$1" = "--" ] && shift
${execPrefix}"$@"
`,
    { mode: 0o755 },
  );
  return { binary: file, args: [] };
}

function runCommand(
  dir: string,
  binary: string,
  args: string[],
  timeouts: { responseMs: number; noProgressMs: number; abortMs: number },
  name: string,
) {
  const runtime: AcpxRuntime = {
    id: "acpx-liveness",
    command: { binary, prefix: [] },
    acpx: { agent: "test", env: {} },
    retention: "short",
    sessionDir: dir,
    activePids: new Map(),
  };
  return runPromptProcess({
    runtime,
    config: runtime.acpx,
    args,
    cwd: dir,
    timeouts,
    parser: new AcpxTranscriptParser(),
    sessionName: name,
  });
}

describe("sandbox wrapper exclusion", () => {
  it("reads shebang interpreter tokens through symlinks and ignores binaries or missing files", () => {
    const dir = makeTmp("live-tool-shebang-");
    try {
      const script = path.join(dir, "tool.js");
      fs.writeFileSync(script, "#!/usr/bin/env node\n", { mode: 0o755 });
      const link = path.join(dir, "tool-link");
      fs.symlinkSync(script, link);
      const bin = path.join(dir, "binary");
      fs.writeFileSync(bin, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
      expect(readShebang(link)).toEqual(["/usr/bin/env", "node"]);
      expect(readShebang(bin)).toBeUndefined();
      expect(readShebang(path.join(dir, "missing"))).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches exact argv and matching shebang interpreters while rejecting supervisors and wrappers with --", () => {
    const expected = ["/usr/bin/bun", "/tmp/script.js"];
    const script = ["/tmp/tool-link"];
    const envShebang = ["/usr/bin/env", "node"];
    const envSShebang = ["/usr/bin/env", "-S", "node", "--no-warnings"];
    const cases: Array<
      [
        ProcessCommand,
        readonly string[],
        readonly string[] | undefined,
        boolean,
      ]
    > = [
      [{ argv: expected }, expected, undefined, true],
      [{ argv: ["/usr/bin/env", ...expected] }, expected, undefined, false],
      [{ argv: ["timeout", "60", ...expected] }, expected, undefined, false],
      [{ argv: ["nice", ...expected] }, expected, undefined, false],
      [
        { argv: ["/usr/bin/bwrap", "--ro-bind", "/", "/", "--", ...expected] },
        expected,
        undefined,
        false,
      ],
      [
        { argv: ["/bin/sh", "wrapper.sh", "--", ...expected] },
        expected,
        undefined,
        false,
      ],
      [{ line: "/usr/bin/bun /tmp/script.js" }, expected, undefined, true],
      [
        { line: "timeout 60 /usr/bin/bun /tmp/script.js" },
        expected,
        undefined,
        false,
      ],
      [
        { line: "/bin/sh wrapper.sh -- /usr/bin/bun /tmp/script.js" },
        expected,
        undefined,
        false,
      ],
      [
        { line: "/usr/bin/node /usr/bin/bun /tmp/script.js" },
        expected,
        undefined,
        false,
      ],
      [{ argv: ["node", ...script] }, script, envShebang, true],
      [{ argv: ["/usr/bin/node", ...script] }, script, envShebang, true],
      [{ argv: ["/usr/bin/env", "node", ...script] }, script, envShebang, true],
      [{ argv: ["timeout", "60", ...script] }, script, envShebang, false],
      [{ argv: ["nice", ...script] }, script, envShebang, false],
      [{ argv: ["/usr/bin/env", "--", ...script] }, script, envShebang, false],
      [{ line: "/usr/bin/node /tmp/tool-link" }, script, envShebang, true],
      [{ line: "timeout 60 /tmp/tool-link" }, script, envShebang, false],
      [
        { argv: ["node", "--no-warnings", ...script] },
        script,
        envSShebang,
        true,
      ],
      [{ argv: ["timeout", "60", ...script] }, script, envSShebang, false],
    ];
    for (const [cmd, exp, shebang, want] of cases) {
      expect(matchesWrappedCommand(cmd, exp, shebang)).toBe(want);
    }
  });

  it("skips a forwarding supervisor between the wrapper and wrapped prompt command", () => {
    const expected = ["/usr/bin/bun", "/tmp/script.js"];
    const children = new Map<number, OsProcess[]>([
      [100, [{ pid: 110, ppid: 100, pgid: 100 }]],
      [110, [{ pid: 120, ppid: 110, pgid: 100 }]],
    ]);
    const commands = new Map<number, ProcessCommand>([
      [100, { argv: ["/bin/sh", "wrapper.sh", "--", ...expected] }],
      [110, { argv: ["timeout", "60", ...expected] }],
      [120, { argv: expected }],
    ]);
    expect(
      findWrappedCommandChain(children, 100, expected, (pid) =>
        commands.get(pid),
      ),
    ).toEqual({ wrapperPids: [110, 100], commandPid: 120 });

    const script = ["/tmp/tool-link"];
    const scriptCommands = new Map<number, ProcessCommand>([
      [100, { argv: ["/bin/sh", "wrapper.sh", "--", ...script] }],
      [110, { argv: ["timeout", "60", ...script] }],
      [120, { argv: ["node", ...script] }],
    ]);
    expect(
      findWrappedCommandChain(
        children,
        100,
        script,
        (pid) => scriptCommands.get(pid),
        ["/usr/bin/env", "node"],
      ),
    ).toEqual({ wrapperPids: [110, 100], commandPid: 120 });
  });

  it("ignores only wrapper ancestors, never sibling detached tool children", () => {
    const expected = ["/usr/bin/bun", "/tmp/script.js"];
    const children = new Map<number, OsProcess[]>([
      [100, [{ pid: 110, ppid: 100, pgid: 100 }]],
      [
        110,
        [
          { pid: 200, ppid: 110, pgid: 200 },
          { pid: 120, ppid: 110, pgid: 100 },
        ],
      ],
    ]);
    const commands = new Map<number, ProcessCommand>([
      [100, { argv: ["/usr/bin/bwrap", "--", ...expected] }],
      [110, { argv: ["/usr/bin/bwrap", "--", ...expected] }],
      [200, { argv: ["/usr/bin/sleep", "60"] }],
      [120, { argv: expected }],
    ]);
    const chain = findWrappedCommandChain(children, 100, expected, (pid) =>
      commands.get(pid),
    );
    expect(chain).toEqual({ wrapperPids: [110, 100], commandPid: 120 });
    expect(
      findWrappedCommandChain(children, 100, ["/usr/bin/other"], (pid) =>
        commands.get(pid),
      ),
    ).toBeUndefined();
  });

  async function expectSandboxTiers(
    prefix: string,
    sandbox: SandboxCommand,
    dir: string,
    shebang?: string,
  ): Promise<void> {
    const run = (name: string, body: string, abortMs: number) => {
      const timeouts = { responseMs: 0, noProgressMs: 1_000, abortMs };
      const script = writeToolScript(dir, `${name}.js`, body, shebang);
      if (!shebang) {
        return runInSandbox(
          sandbox,
          () => runScript(dir, script, timeouts, `${prefix}-${name}`).pending,
        );
      }
      const link = path.join(dir, `${name}-link`);
      fs.symlinkSync(script, link);
      return runInSandbox(sandbox, () =>
        runCommand(dir, link, [], timeouts, `${prefix}-${name}`),
      );
    };
    // Silence counts from the first frame, which a loaded host delays by its
    // spawn latency; only a real hang reaches this abort bound.
    const idle = await run("idle", NEVER_RETURNING_TOOL, 60_000);
    expect(idle.timedOut).toBe(true);
    expect(idle.timeoutTier).toBe("no-progress");
    const live = await run("live", HUNG_LIVE_TOOL, 4_000);
    expect(live.timedOut).toBe(true);
    expect(live.timeoutTier).toBe("abort");
  }

  it.skipIf(process.platform === "win32")(
    "ends a shell-wrapped silent tool call with no subprocess at no-progress and holds a live child to abort",
    async () => {
      const dir = makeTmp("live-tool-shell-wrap-");
      try {
        await expectSandboxTiers("shell", forkAndWaitShellWrapper(dir), dir);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32" || !TIMEOUT_BIN)(
    "ends a supervisor-wrapped silent tool call with no subprocess at no-progress and holds a live child to abort",
    async () => {
      const dir = makeTmp("live-tool-supervisor-");
      try {
        const sandbox = forkAndWaitShellWrapper(dir, `exec ${TIMEOUT_BIN} 60 `);
        await expectSandboxTiers("sup", sandbox, dir);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32" || !TIMEOUT_BIN || !NODE_BIN)(
    "ends a supervisor-wrapped symlinked shebang script at no-progress when idle and holds a live child to abort",
    async () => {
      const dir = makeTmp("live-tool-supervisor-shebang-");
      try {
        const sandbox = forkAndWaitShellWrapper(dir, `exec ${TIMEOUT_BIN} 60 `);
        await expectSandboxTiers("sup-sh", sandbox, dir, "#!/usr/bin/env node");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!BWRAP)(
    "ends a bwrap-wrapped silent tool call with no subprocess at no-progress and holds a live child to abort",
    async () => {
      const dir = makeTmp("live-tool-bwrap-");
      try {
        await expectSandboxTiers("bwrap", bwrapBase(["--bind", dir, dir]), dir);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
