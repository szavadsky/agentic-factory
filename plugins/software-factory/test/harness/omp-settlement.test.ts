import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { logger } from "../../src/core/logger.js";
import { hostOs } from "../../src/core/os/index.js";
import type { JobContainment } from "../../src/core/os/types.js";
import { reapGateProcesses } from "../../src/core/seam-processes.js";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import {
  OmpRpc,
  OmpRpcExit,
  OmpRpcTimeout,
} from "../../src/harness/omp/rpc.js";
import { killPids, waitDead, waitForPid } from "../helpers/process.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";

/**
 * A fake that exits while a detached descendant keeps its inherited stdio
 * open, so the leader's `close` is withheld past the exit.
 */
function heldStdioOmpScript(holderFile: string): string {
  return `
import { spawn } from "node:child_process";
import fs from "node:fs";
const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
  detached: true,
  stdio: "inherit",
});
holder.unref();
fs.writeFileSync(${JSON.stringify(holderFile)}, String(holder.pid));
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
setTimeout(() => process.exit(3), 50);
`;
}

/** A fake omp RPC that answers one prompt and the ended-session queries. */
const TURN_OMP = `
const readline = require("node:readline");
const write = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
write({ type: "ready", protocolVersion: 1 });
let prompted = false;
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  const respond = (data) => write({ id: frame.id, type: "response", command: frame.type, success: true, data });
  if (frame.type === "get_session_stats") {
    respond(prompted
      ? { sessionId: "s", tokens: { input: 5, output: 3 } }
      : { sessionId: "s", tokens: { input: 0, output: 0 } });
  } else if (frame.type === "get_last_assistant_text") {
    respond({ text: "PONG" });
  } else if (frame.type === "get_state") {
    respond({ sessionId: "s", model: { provider: "p", id: "m" } });
  } else if (frame.type === "prompt") {
    prompted = true;
    write({ type: "message_end", message: { role: "assistant", usage: { input: 5, output: 3 }, stopReason: "stop", content: "PONG" } });
    write({ type: "prompt_result", id: frame.id, status: "completed", sessionSettled: true });
  }
});
`;

/** A fake omp RPC that writes ready, then hangs forever ignoring stdin. */
const HUNG_OMP = `
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
setInterval(() => {}, 1000);
`;

describe("omp seam settlement", () => {
  it("rejects frame waiters on exit while a surviving holder withholds close", async () => {
    const dir = makeTmp("omp-held-stdio-");
    const holderFile = path.join(dir, "holder.pid");
    const binary = writeStubExecutable(
      dir,
      "fake-omp.js",
      heldStdioOmpScript(holderFile),
    );
    let rpc: OmpRpc | undefined;
    let holderPid = 0;
    try {
      rpc = new OmpRpc({ binary, args: [], cwd: dir });
      holderPid = await waitForPid(holderFile);
      let waiterError: unknown;
      await rpc
        .awaitFrame((frame) => frame.type === "never", 3_000, "ready")
        .catch((error: unknown) => {
          waiterError = error;
        });
      expect(waiterError).toBeInstanceOf(OmpRpcExit);
      expect(waiterError).not.toBeInstanceOf(OmpRpcTimeout);
      // The one settlement runs behind the rejection; `exited` waits for it
      // rather than resolving on the leader's exit alone.
      await rpc.exited;
    } finally {
      if (holderPid > 0) {
        killPids([holderPid]);
        hostOs().killGroup(holderPid, "SIGKILL");
      }
      if (rpc !== undefined) killPids([rpc.pid]);
      removeTree(dir);
    }
  });

  it("reports an unavailable process table as infra beside the turn's result", async () => {
    const dir = makeTmp("omp-settlement-");
    const binary = writeStubExecutable(dir, "fake-omp.js", TURN_OMP);
    const harness = new OmpHarness({
      binary,
      sessionDir: path.join(dir, "sessions"),
      retention: "short",
      readyTimeoutMs: 30_000,
    });
    const os = hostOs();
    const processes = spyOn(os, "processes").mockReturnValue(undefined);
    const warned = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const result = await harness.turn({
        model: { id: "provider/fixture" },
        cwd: dir,
        prompt: "go",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 10_000 },
      });
      expect(result.stop).toMatchObject({ kind: "infra", cause: "crash" });
      if (result.stop.kind !== "infra") throw new Error("expected infra");
      expect(result.stop.details).toContain("seam cleanup did not settle");
      expect(result.text).toBe("PONG");
      expect(result.session?.id).toBe("s");
      expect(result.usage.in).toBe(5);
      expect(
        warned.mock.calls.filter((call) =>
          String(call[0]).includes("seam cleanup"),
        ),
      ).toHaveLength(0);
    } finally {
      processes.mockRestore();
      warned.mockRestore();
      await reapGateProcesses(dir);
      removeTree(dir);
    }
  });

  it.skipIf(process.platform !== "win32")(
    "closes the seam job when enrollment fails at launch",
    async () => {
      const dir = makeTmp("omp-seam-job-enroll-");
      const binary = writeStubExecutable(dir, "fake-omp.js", TURN_OMP);
      const calls: string[] = [];
      const job: JobContainment = {
        enrollProcess: () => {
          throw new Error("enroll boom");
        },
        activeProcesses: () => [],
        terminate: () => {
          calls.push("terminate");
        },
        release: () => {},
        close: () => {
          calls.push("close");
        },
      };
      const created = spyOn(hostOs(), "createJobContainment").mockReturnValue(
        job,
      );
      try {
        let launchError: unknown;
        await OmpRpc.launch({ binary, args: [], cwd: dir }).catch(
          (error: unknown) => {
            launchError = error;
          },
        );
        expect(launchError).toBeInstanceOf(Error);
        expect((launchError as Error).message).toContain("enroll boom");
        expect(calls).toEqual(["terminate", "close"]);
      } finally {
        created.mockRestore();
        removeTree(dir);
      }
    },
  );

  it.skipIf(process.platform !== "win32")(
    "surfaces a seam job cleanup failure beside the launch error",
    async () => {
      const dir = makeTmp("omp-seam-job-cleanup-");
      const binary = writeStubExecutable(dir, "fake-omp.js", TURN_OMP);
      const calls: string[] = [];
      const job: JobContainment = {
        enrollProcess: () => {
          throw new Error("enroll boom");
        },
        activeProcesses: () => [],
        terminate: () => {
          calls.push("terminate");
          throw new Error("terminate boom");
        },
        release: () => {},
        close: () => {
          calls.push("close");
        },
      };
      const created = spyOn(hostOs(), "createJobContainment").mockReturnValue(
        job,
      );
      try {
        let launchError: unknown;
        await OmpRpc.launch({ binary, args: [], cwd: dir }).catch(
          (error: unknown) => {
            launchError = error;
          },
        );
        expect(launchError).toBeInstanceOf(Error);
        expect((launchError as Error).message).toContain("enroll boom");
        expect((launchError as Error).message).toContain("terminate boom");
        expect(calls).toContain("close");
      } finally {
        created.mockRestore();
        removeTree(dir);
      }
    },
  );

  it("does not signal an rpc child whose live identity no longer matches", async () => {
    const dir = makeTmp("omp-identity-mismatch-");
    const binary = writeStubExecutable(dir, "fake-omp.js", HUNG_OMP);
    const os = hostOs();
    // No job containment: the stub surviving close must show the kill site
    // did not fall back to signalling its pid.
    const createJob = spyOn(hostOs(), "createJobContainment").mockReturnValue(
      undefined,
    );
    let current: string | undefined = "leader";
    const realProcessStartTime = os.processStartTime.bind(os);
    const processStartTime = spyOn(os, "processStartTime").mockImplementation(
      (pid: number) => (pid > 0 ? current : realProcessStartTime(pid)),
    );
    const killGroupCallers: string[] = [];
    const killGroup = spyOn(os, "killGroup").mockImplementation(() => {
      killGroupCallers.push(
        new Error().stack
          ?.split("\n")
          .slice(2)
          .find((line) => !line.includes("at unknown")) ?? "",
      );
    });
    let rpc: OmpRpc | undefined;
    try {
      rpc = new OmpRpc({ binary, args: [], cwd: dir });
      expect(rpc.pid).toBeGreaterThan(0);
      expect(hostOs().isProcessAlive(rpc.pid)).toBe(true);
      await rpc.awaitFrame((frame) => frame.type === "ready", 30_000, "ready");
      // The claim no longer matches; seam settlement may still signal from
      // its own fresh snapshot (spy no-op), so assertions target kill-site
      // calls by caller frame and stub liveness — a child.kill fallback
      // would kill the stub.
      current = "reuser";
      await rpc.close(200);
      expect(
        killGroupCallers.filter((caller) => caller.includes("rpc.ts")),
      ).toEqual([]);
      expect(hostOs().isProcessAlive(rpc.pid)).toBe(true);
    } finally {
      processStartTime.mockRestore();
      killGroup.mockRestore();
      createJob.mockRestore();
      if (rpc !== undefined) {
        hostOs().killGroup(rpc.pid, "SIGKILL");
        killPids([rpc.pid]);
        await waitDead([rpc.pid], 10_000);
      }
      removeTree(dir);
    }
  });
});
