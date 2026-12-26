import { describe, expect, it, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { childEnv } from "../../src/core/env.js";
import { hostOs } from "../../src/core/os/index.js";
import type { JobContainment } from "../../src/core/os/types.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import {
  JOB_DRAIN_MS,
  spawnSeamProcess,
  terminateSeamJob,
} from "../../src/core/seam-job.js";
import {
  reapGateProcesses,
  trackSeamGroup,
} from "../../src/core/seam-processes.js";
import { runGateCommand } from "../../src/kernel/gate-command.js";
import { runDeclaredGate } from "../../src/kernel/gates.js";
import { waitDead } from "../helpers/process.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";

const DETACH = "perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV'";
const healthy = { shellScratchProblems: () => [] };
const scratchGate = {
  id: "scratch",
  command: "true",
  env: { TMPDIR: ".cache/gate" },
};

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

interface Descendant {
  pid: number;
  ppid: number;
}

/** The native pids the descendant wrote: its own and its setsid parent's. */
function readDescendant(file: string): Descendant | undefined {
  if (!fs.existsSync(file)) return undefined;
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as {
      pid?: unknown;
      ppid?: unknown;
    };
    return typeof value.pid === "number" && typeof value.ppid === "number"
      ? { pid: value.pid, ppid: value.ppid }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Spawns a detached sleeper outside any seam; its pid is its own identity. */
function spawnForeignControl(cwd: string): number {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  if (child.pid === undefined) throw new Error("foreign control did not spawn");
  return child.pid;
}

/** Kills `pid` only if it is still the process `token` identifies. */
async function removeVerified(
  pid: number | undefined,
  token: string | undefined,
): Promise<void> {
  if (pid === undefined || pid === process.pid) return;
  if (!hostOs().isProcessAlive(pid)) return;
  const expected = token ?? hostOs().processStartTime(pid);
  if (expected === undefined) return;
  if (hostOs().processStartTime(pid) !== expected) return;
  process.kill(pid, "SIGKILL");
  await waitDead([pid], 10_000);
}

/**
 * Writes the Git-shell intermediate script that leaves a setsid descendant:
 * the script backgrounds perl's setsid child, waits for the descendant's native
 * identity, then exits so the descendant outlives its intermediate.
 */
function writeDescendantScript(dir: string): string {
  const file = path.join(dir, "descendant.json");
  const sleeper = `require("node:fs").writeFileSync("descendant.json", JSON.stringify({ pid: process.pid, ppid: process.ppid })); setTimeout(() => {}, 60000)`;
  fs.writeFileSync(
    path.join(dir, "run.sh"),
    [
      `${DETACH} ${shQuote(process.execPath)} -e ${shQuote(sleeper)} </dev/null >/dev/null 2>&1 &`,
      `i=0; while [ ! -s descendant.json ] && [ $i -lt 200 ]; do i=$((i+1)); sleep 0.05; done`,
      `[ -s descendant.json ] || exit 99`,
    ].join("\n"),
  );
  return file;
}

/** Snapshots the descendant and its setsid parent while the job still owns them. */
function observeDescendant(
  file: string,
  active: number[],
  control: number | undefined,
): {
  active: number[];
  bunAlive: boolean;
  bunToken: string | undefined;
  setsidAlive: boolean;
  setsidToken: string | undefined;
  setsidParentAlive: boolean;
  controlAlive: boolean;
} {
  const table = hostOs().processes() ?? [];
  const found = readDescendant(file);
  const setsidRow =
    found === undefined
      ? undefined
      : table.find((proc) => proc.pid === found.ppid);
  return {
    active,
    bunAlive: found !== undefined && hostOs().isProcessAlive(found.pid),
    bunToken:
      found === undefined ? undefined : hostOs().processStartTime(found.pid),
    setsidAlive: found !== undefined && hostOs().isProcessAlive(found.ppid),
    setsidToken:
      found === undefined ? undefined : hostOs().processStartTime(found.ppid),
    setsidParentAlive:
      setsidRow !== undefined &&
      table.some((proc) => proc.pid === setsidRow.ppid),
    controlAlive:
      control !== undefined ? hostOs().isProcessAlive(control) : false,
  };
}

/** Wraps a real job to observe its membership at termination. */
function observeJob(
  originalCreate: () => JobContainment | undefined,
  onTerminate: (active: number[]) => void,
  onActive: (active: number[] | undefined) => void,
  onClose: () => void,
): () => JobContainment | undefined {
  return () => {
    const delegate = originalCreate();
    if (delegate === undefined) return delegate;
    return {
      enrollProcess: (handle) => delegate.enrollProcess(handle),
      activeProcesses: () => {
        const active = delegate.activeProcesses();
        onActive(active);
        return active;
      },
      terminate: () => {
        onTerminate(delegate.activeProcesses() ?? []);
        delegate.terminate();
      },
      release: () => {
        delegate.release();
      },
      close: () => {
        delegate.close();
        onClose();
      },
    };
  };
}

describe("gate seam job ownership", () => {
  it.skipIf(process.platform !== "win32")(
    "drains the job after the Git shell's setsid descendant outlives its intermediate; a foreign control survives",
    async () => {
      const root = makeTmp("gate-seam-setsid-");
      const jsonFile = path.join(root, "descendant.json");
      let control: number | undefined;
      let payload: Descendant | undefined;
      let observed: ReturnType<typeof observeDescendant> | undefined;
      let lastActive: number[] | undefined;
      let closed = false;
      const originalCreate = hostOs().createJobContainment.bind(hostOs());
      const jobSpy = spyOn(hostOs(), "createJobContainment").mockImplementation(
        observeJob(
          originalCreate,
          (active) => {
            observed = observeDescendant(jsonFile, active, control);
          },
          (active) => {
            lastActive = active;
          },
          () => {
            closed = true;
          },
        ),
      );
      try {
        control = spawnForeignControl(root);
        expect(
          hostOs()
            .shell(":")
            .executable.replaceAll("\\", "/")
            .toLowerCase()
            .endsWith("/usr/bin/sh.exe"),
        ).toBe(true);
        writeDescendantScript(root);
        const run = await runGateCommand(
          root,
          scratchGate,
          "sh run.sh",
          undefined,
          undefined,
          healthy,
        );
        expect(run.result.code).toBe(0);
        expect(run.cleanup).toBeUndefined();
        payload = readDescendant(jsonFile);
        if (payload === undefined) {
          throw new Error("the gate shell wrote no descendant identity");
        }
        expect(observed?.bunAlive).toBe(true);
        expect(observed?.bunToken).toBeDefined();
        expect(observed?.setsidAlive).toBe(true);
        expect(observed?.setsidToken).toBeDefined();
        expect(observed?.active).toContain(payload.pid);
        expect(observed?.active).toContain(payload.ppid);
        expect(observed?.active).not.toContain(control!);
        expect(observed?.setsidParentAlive).toBe(false);
        expect(observed?.controlAlive).toBe(true);
        expect(lastActive).toEqual([]);
        expect(closed).toBe(true);
        expect(await waitDead([payload.pid, payload.ppid])).toEqual([]);
        expect(hostOs().isProcessAlive(control!)).toBe(true);
      } finally {
        jobSpy.mockRestore();
        await removeVerified(payload?.pid, observed?.bunToken);
        await removeVerified(payload?.ppid, observed?.setsidToken);
        await removeVerified(control, undefined);
        removeTree(root);
      }
    },
  );

  it.skipIf(process.platform !== "win32")(
    "reapGateProcesses drains a tracked seam's job for the setsid descendant and spares a foreign control",
    async () => {
      const dir = makeTmp("gate-seam-removal-");
      const jsonFile = path.join(dir, "descendant.json");
      const seamId = newSeamId();
      let control: number | undefined;
      let payload: Descendant | undefined;
      let release: (() => void) | undefined;
      let observed: ReturnType<typeof observeDescendant> | undefined;
      let lastActive: number[] | undefined;
      let closed = false;
      const originalCreate = hostOs().createJobContainment.bind(hostOs());
      const jobSpy = spyOn(hostOs(), "createJobContainment").mockImplementation(
        observeJob(
          originalCreate,
          (active) => {
            observed = observeDescendant(jsonFile, active, control);
          },
          (active) => {
            lastActive = active;
          },
          () => {
            closed = true;
          },
        ),
      );
      try {
        control = spawnForeignControl(dir);
        writeDescendantScript(dir);
        const spec = hostOs().shell("sh run.sh");
        const child = spawnSeamProcess(seamId, {
          executable: spec.executable,
          args: spec.args,
          cwd: dir,
          env: childEnv({ set: spec.env ?? {}, seam: seamId }),
          detached: true,
        });
        const leader = child.pid ?? 0;
        expect(leader).toBeGreaterThan(0);
        release = trackSeamGroup(dir, leader, seamId);
        await new Promise<void>((resolve, reject) => {
          child.once("close", (code, signal) => {
            if (code === 0) resolve();
            else
              reject(
                new Error(
                  `gate shell exited ${code === null ? (signal ?? "unknown") : code}`,
                ),
              );
          });
          child.once("error", reject);
        });
        expect(hostOs().isProcessAlive(leader)).toBe(false);
        payload = readDescendant(jsonFile);
        if (payload === undefined) {
          throw new Error("the gate shell wrote no descendant identity");
        }
        expect(hostOs().isProcessAlive(payload.pid)).toBe(true);
        expect(hostOs().isProcessAlive(payload.ppid)).toBe(true);
        expect(hostOs().isProcessAlive(control)).toBe(true);

        await reapGateProcesses(dir);

        expect(observed?.bunAlive).toBe(true);
        expect(observed?.setsidAlive).toBe(true);
        expect(observed?.setsidToken).toBeDefined();
        expect(observed?.active).toContain(payload.pid);
        expect(observed?.active).toContain(payload.ppid);
        expect(observed?.active).not.toContain(control!);
        expect(observed?.setsidParentAlive).toBe(false);
        expect(observed?.controlAlive).toBe(true);
        expect(lastActive).toEqual([]);
        expect(closed).toBe(true);
        expect(await waitDead([payload.pid, payload.ppid])).toEqual([]);
        expect(hostOs().isProcessAlive(control!)).toBe(true);
      } finally {
        jobSpy.mockRestore();
        release?.();
        await terminateSeamJob(seamId);
        await removeVerified(payload?.pid, observed?.bunToken);
        await removeVerified(payload?.ppid, observed?.setsidToken);
        await removeVerified(control, undefined);
        removeTree(dir);
      }
    },
  );

  it("refuses the launch when job creation fails and records the refusal", async () => {
    const root = makeTmp("gate-job-create-");
    const marker = path.join(root, "ran.txt");
    const created = spyOn(hostOs(), "createJobContainment").mockImplementation(
      () => {
        throw new Error("create boom");
      },
    );
    try {
      const { res, check } = await runDeclaredGate(
        root,
        { id: "launch", command: "printf ran > ran.txt" },
        undefined,
        undefined,
        undefined,
        healthy,
      );
      expect(fs.existsSync(marker)).toBe(false);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("create boom");
      expect(check.ok).toBe(false);
      expect(check.output).toContain("create boom");
    } finally {
      created.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "win32")(
    "refuses the launch when enrollment fails and keeps the launch and cleanup errors",
    async () => {
      const root = makeTmp("gate-job-enroll-");
      const marker = path.join(root, "ran.txt");
      const job: JobContainment = {
        enrollProcess: () => {
          throw new Error("enroll boom");
        },
        activeProcesses: () => [],
        terminate: () => {
          throw new Error("terminate boom");
        },
        release: () => {},
        close: () => {},
      };
      const created = spyOn(hostOs(), "createJobContainment").mockReturnValue(
        job,
      );
      try {
        const { res, check } = await runDeclaredGate(
          root,
          { id: "launch", command: "printf ran > ran.txt" },
          undefined,
          undefined,
          undefined,
          healthy,
        );
        expect(fs.existsSync(marker)).toBe(false);
        expect(res.code).toBe(1);
        expect(res.stderr).toContain("enroll boom");
        expect(check.ok).toBe(false);
        expect(check.output).toContain("enroll boom");
        const details = check.details as Record<string, unknown>;
        expect(details.kind).toBe("infra");
        expect(details.cleanup).toMatchObject({
          kind: "infra",
          cause: expect.stringContaining("terminate boom"),
        });
      } finally {
        created.mockRestore();
        await reapGateProcesses(root);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("keeps passing and failing gate results when the seam job does not drain", async () => {
    const root = makeTmp("gate-job-drain-");
    const calls: string[] = [];
    const job: JobContainment = {
      enrollProcess: () => {},
      activeProcesses: () => [4242],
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
      const pass = await runDeclaredGate(
        root,
        { id: "passing", command: "printf 'pass output marker\\n'" },
        undefined,
        undefined,
        undefined,
        healthy,
      );
      expect(pass.res.code).toBe(0);
      expect(pass.check.ok).toBe(true);
      expect(pass.check.output).toContain("pass output marker");
      expect(pass.check.fingerprint.length).toBeGreaterThan(0);
      const passDetails = pass.check.details as Record<string, unknown>;
      expect(passDetails.kind).toBe("infra");
      expect(passDetails.cleanup).toMatchObject({
        kind: "infra",
        cause: expect.stringContaining(
          `did not drain within ${JOB_DRAIN_MS} ms`,
        ),
      });

      const fail = await runDeclaredGate(
        root,
        { id: "failing", command: "printf 'fail output marker\\n'; exit 3" },
        undefined,
        undefined,
        undefined,
        healthy,
      );
      expect(fail.res.code).toBe(3);
      expect(fail.check.ok).toBe(false);
      expect(fail.check.summary).toBe("exit 3");
      expect(fail.check.output).toContain("fail output marker");
      expect(fail.check.fingerprint.length).toBeGreaterThan(0);
      const failDetails = fail.check.details as Record<string, unknown>;
      expect(failDetails.kind).toBe("infra");
      expect(failDetails.cleanup).toMatchObject({
        kind: "infra",
        cause: expect.stringContaining(
          `did not drain within ${JOB_DRAIN_MS} ms`,
        ),
      });
      expect(calls).toEqual(["terminate", "close", "terminate", "close"]);
    } finally {
      created.mockRestore();
      await reapGateProcesses(root);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
